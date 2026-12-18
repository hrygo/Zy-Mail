import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { canonicalRequest } from "../src/security/approval-token.js";
import { createMailApprovalGrantsService } from "../src/services/mail-approval-grants.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { createMailDeliveryAttemptsService } from "../src/services/mail-delivery-attempts.js";
import { createMailDraftDeliveryService } from "../src/services/mail-draft-delivery.js";
import { reconcileDelivery } from "../src/services/mail-delivery-reconcile.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { hashCanonical } from "../src/workspace/canonical.js";
import { newPublicId } from "../src/workspace/ids.js";
import { insertObjectResource } from "./helpers/v2-resource-fixtures.js";

process.env.ZYMAIL_POLICY_TEST = "1";

const ACTOR = "agent:compose";
const BASE_TIME = Date.parse("2026-09-05T08:00:00.000Z");

function fixture(t, { leaseMs = 60_000 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "zy-mail-delivery-recovery-"));
  const db = createDatabase(":memory:");
  initSchema(db);
  let now = BASE_TIME;
  const clock = () => new Date(now);
  const draftService = createMailDraftService({ db, clock });
  const approvalService = createMailDraftApprovalService({
    db,
    clock,
    approvalStorePath: join(root, "approval-tokens.json"),
  });
  const grants = createMailApprovalGrantsService({ db, clock, approvalService });
  const attempts = createMailDeliveryAttemptsService({ db, clock, leaseMs });
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { db, root, draftService, approvalService, grants, attempts, clock, advanceTime: (ms) => { now += ms; } };
}

function deliveryService(fx, { session, verifyAndPersist } = {}) {
  return createMailDraftDeliveryService({
    db: fx.db,
    approvalService: fx.approvalService,
    objectStore: null,
    grantsService: fx.grants,
    attemptsService: fx.attempts,
    sessionFactory: () => session,
    verifyAndPersist: verifyAndPersist || (async () => ({
      ok: true,
      status: "OK",
      sentMid: "sent-api-mid",
      sentServerMid: "sent-api-mid",
      attempts: 1,
      message: {
        mid: "sent-api-mid",
        messageId: "sent-rfc-id",
        htmlBody: "<p>Please review.</p>",
        attachments: [],
      },
      persisted: true,
      persistence: { emailId: 1 },
    })),
  });
}

function workingSession(sent) {
  return {
    async init() {},
    async sendMail(request) {
      sent.push(request);
      return { mid: "sent-api-mid", msid: "1" };
    },
  };
}

/**
 * Drive a draft all the way to a granted human approval.
 *
 * Returns the identifiers a send needs, so each test can then vary only the
 * one thing it is about.
 */
async function approvedDraft(fx, overrides = {}) {
  const draft = await fx.draftService.createDraft({
    request_id: newPublicId("req"),
    actor: ACTOR,
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Quarterly review",
    html_body: "<p>Please review.</p>",
    ...overrides,
  });
  const preview = fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id,
    actor: ACTOR,
    request_id: newPublicId("req"),
  });
  fx.grants.approveFromLocalUi({
    request_id: preview.approval_request_id,
    draft_id: draft.draft_id,
    expected_revision_id: draft.revision_id,
    expected_content_hash: preview.content_hash,
    approved_by: "local_user",
  });
  return { draft, preview };
}

function failingSendSession(error = "connection reset after submit") {
  return {
    async init() {},
    async sendMail() {
      throw new Error(error);
    },
  };
}

/**
 * A send the server accepted but that never got locally verified.
 *
 * This is the only state with a server identifier recorded, so it is the only
 * state reconciliation can meaningfully ask the server about. A transport
 * failure records no identifier at all — and refusing to guess one is the
 * point, not an inconvenience.
 */
async function acceptedAttempt(fx) {
  const { draft, preview } = await approvedDraft(fx);
  const service = deliveryService(fx, {
    session: {
      async init() {},
      async sendMail() {
        return { mid: "sent-api-mid", msid: "1" };
      },
    },
    verifyAndPersist: async () => {
      throw new Error("verification unavailable");
    },
  });
  const sent = await service.sendAuthorizedDraft({
    request_id: newPublicId("req"),
    draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id,
    actor: ACTOR,
  });
  assert.equal(sent.delivery.stage, "accepted");
  return sent;
}

test("changes to a verified policy refuse an original preview and grant even when force stays required", async (t) => {
  const fx = fixture(t);
  const path = join(fx.root, "recipient-policy.json");
  const oldPath = process.env.ZYMAIL_POLICY_FILE;
  process.env.ZYMAIL_POLICY_FILE = path;
  t.after(() => {
    if (oldPath === undefined) delete process.env.ZYMAIL_POLICY_FILE;
    else process.env.ZYMAIL_POLICY_FILE = oldPath;
  });
  function writePolicy(second) {
    writeFileSync(path, JSON.stringify({
      kind: "zymail-recipient-policy",
      schema_version: 1,
      policy_version: "1.0.0",
      protected_recipients: ["recipient@example.test", second],
    }));
  }

  writePolicy("previous@example.test");
  const makeDraft = () => fx.draftService.createDraft({
    request_id: newPublicId("req"),
    actor: ACTOR,
    to: ["recipient@example.test"],
    subject: "Quarterly review",
    html_body: "<p>Please review.</p>",
  });
  const preview = (draft) => fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id, actor: ACTOR, request_id: newPublicId("req"),
  });
  const approve = (draft, request) => fx.grants.approveFromLocalUi({
    request_id: request.approval_request_id,
    draft_id: draft.draft_id,
    expected_revision_id: draft.revision_id,
    expected_content_hash: request.content_hash,
    approved_by: "local_user",
    force_approved: true,
  });
  const pending = await makeDraft();
  const pendingPreview = preview(pending);
  const approved = await makeDraft();
  const approvedPreview = preview(approved);
  assert.equal(pendingPreview.force_required, true);
  assert.equal(approvedPreview.force_required, true);
  assert.equal(approve(approved, approvedPreview).status, "approved");

  writePolicy("replacement@example.test");
  assert.equal(fx.approvalService.currentPolicyBinding(approved.draft_id).force_required, true);
  assert.throws(() => approve(pending, pendingPreview), { code: "APPROVAL_POLICY_CHANGED" });
  assert.throws(() => approve(approved, approvedPreview), { code: "APPROVAL_POLICY_CHANGED" });
  const sent = [];
  const service = deliveryService(fx, { session: workingSession(sent) });
  const requestId = newPublicId("req");
  await assert.rejects(service.sendAuthorizedDraft({
    request_id: requestId, draft_id: approved.draft_id,
    approval_request_id: approvedPreview.approval_request_id, actor: ACTOR,
  }), { code: "APPROVAL_POLICY_CHANGED" });
  assert.equal(fx.attempts.findByRequestId(requestId), null);
  assert.equal(sent.length, 0);
  assert.equal(fx.grants.getRequest(approvedPreview.approval_request_id).status, "approved");

  const freshPreview = preview(approved);
  assert.equal(approve(approved, freshPreview).status, "approved");
  assert.equal((await service.sendAuthorizedDraft({
    request_id: newPublicId("req"), draft_id: approved.draft_id,
    approval_request_id: freshPreview.approval_request_id, actor: ACTOR,
  })).delivery.stage, "verified");
  assert.equal(sent.length, 1);
});

test("a policy change during local preparation closes the attempt before sending", async (t) => {
  const fx = fixture(t);
  const path = join(fx.root, "recipient-policy.json");
  const oldPath = process.env.ZYMAIL_POLICY_FILE;
  process.env.ZYMAIL_POLICY_FILE = path;
  t.after(() => {
    if (oldPath === undefined) delete process.env.ZYMAIL_POLICY_FILE;
    else process.env.ZYMAIL_POLICY_FILE = oldPath;
  });
  const policy = (policy_version) => JSON.stringify({
    kind: "zymail-recipient-policy", schema_version: 1, policy_version, protected_recipients: [],
  });
  writeFileSync(path, policy("1.0.0"));
  const { draft, preview } = await approvedDraft(fx);
  const sent = [];
  const service = deliveryService(fx, {
    session: {
      ...workingSession(sent),
      async init() { writeFileSync(path, policy("1.1.0")); },
    },
  });
  const request_id = newPublicId("req");
  await assert.rejects(service.sendAuthorizedDraft({
    request_id, draft_id: draft.draft_id, actor: ACTOR, approval_request_id: preview.approval_request_id,
  }), { code: "APPROVAL_POLICY_CHANGED" });
  assert.equal(sent.length, 0);
  assert.equal(fx.attempts.findByRequestId(request_id).stage, "not_sent");
  assert.equal(fx.draftService.getDraft(draft.draft_id).status, "failed");
});

test("a historical approval with the former force-only fingerprint cannot be used", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const oldCanonical = JSON.parse(canonicalRequest({
    to: ["recipient@example.test"],
    subject: "Quarterly review",
    html: "<p>Please review.</p>",
  }));
  delete oldCanonical.recipient_policy_hash;
  oldCanonical.schema_version = 1;
  const legacyFingerprint = hashCanonical("mail-draft-policy", 1, {
    content_digest: createHash("sha256").update(JSON.stringify(oldCanonical)).digest("hex"),
    force_required: false,
  });
  fx.db.prepare("UPDATE mail_approval_requests SET policy_fingerprint = ? WHERE request_id = ?")
    .run(legacyFingerprint, preview.approval_request_id);

  const sent = [];
  const service = deliveryService(fx, { session: workingSession(sent) });
  const request_id = newPublicId("req");
  await assert.rejects(service.sendAuthorizedDraft({
    request_id, draft_id: draft.draft_id, actor: ACTOR, approval_request_id: preview.approval_request_id,
  }), { code: "APPROVAL_POLICY_CHANGED" });
  assert.equal(sent.length, 0);
  assert.equal(fx.attempts.findByRequestId(request_id), null);
});

test("an expired prepared attempt is fenced and released without contacting the server", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const sent = [];
  let notifyInit;
  let releaseInit;
  const enteredInit = new Promise((resolve) => { notifyInit = resolve; });
  const pausedInit = new Promise((resolve) => { releaseInit = resolve; });
  const service = deliveryService(fx, {
    session: {
      ...workingSession(sent),
      async init() { notifyInit(); await pausedInit; },
    },
  });
  const request = {
    request_id: newPublicId("req"), draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id, actor: ACTOR,
  };
  const pending = service.sendAuthorizedDraft(request);
  const observed = pending.catch((error) => error);
  try {
    await enteredInit;
    const original = fx.attempts.findByRequestId(request.request_id);
    const reconcile = () => reconcileDelivery({
      db: fx.db, attemptsService: fx.attempts, deliveryId: original.delivery_id, clock: fx.clock,
      sessionFactory() { assert.fail("a prepared delivery must have no remote reconciliation"); },
    });
    const live = await reconcile();
    assert.equal(live.reason, "prepared_lease_active");
    assert.equal(live.delivery.stage, "prepared");

    fx.advanceTime(60_001);
    const expired = await reconcile();
    assert.equal(expired.reconciled, true);
    assert.equal(expired.reason, "prepared_attempt_recovered");
    assert.equal(expired.delivery.stage, "not_sent");
    assert.equal(expired.delivery.owner_id, null);
    assert.equal(fx.grants.getRequest(preview.approval_request_id).status, "consumed");
    assert.equal(fx.draftService.getDraft(draft.draft_id).status, "failed");
    assert.equal((await reconcile()).reconciled, false);
    assert.equal((await service.sendAuthorizedDraft(request)).delivery.delivery_id, original.delivery_id);

    const freshPreview = fx.grants.previewForApprovalRequest({
      draft_id: draft.draft_id, actor: ACTOR, request_id: newPublicId("req"),
    });
    assert.equal(freshPreview.force_required, false);
    fx.grants.approveFromLocalUi({
      request_id: freshPreview.approval_request_id, draft_id: draft.draft_id,
      expected_revision_id: draft.revision_id, expected_content_hash: freshPreview.content_hash,
      approved_by: "local_user",
    });
    releaseInit();
    assert.equal((await observed).code, "DELIVERY_PREPARED_FENCED");
    assert.equal(sent.length, 0);

    const replacement = await deliveryService(fx, { session: workingSession(sent) }).sendAuthorizedDraft({
      ...request, request_id: newPublicId("req"), approval_request_id: freshPreview.approval_request_id,
    });
    assert.equal(replacement.delivery.stage, "verified");
    assert.equal(sent.length, 1);
  } finally {
    releaseInit();
    await observed;
  }
});

test("an authorized send records one verified attempt and consumes the approval", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const sent = [];
  const service = deliveryService(fx, { session: workingSession(sent) });

  const result = await service.sendAuthorizedDraft({
    request_id: newPublicId("req"),
    draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id,
    actor: ACTOR,
  });

  assert.equal(sent.length, 1);
  assert.equal(result.status, "sent");
  assert.equal(result.delivery.stage, "verified");
  assert.equal(result.delivery.approval_request_id, preview.approval_request_id);
  assert.equal(
    fx.grants.getRequest(preview.approval_request_id).status,
    "consumed",
  );
  assert.equal(
    fx.grants.getRequest(preview.approval_request_id).consumed_delivery_id,
    result.delivery.delivery_id,
  );
});

test("replaying a request id returns the original delivery and sends nothing new", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const sent = [];
  const service = deliveryService(fx, { session: workingSession(sent) });
  const requestId = newPublicId("req");

  const first = await service.sendAuthorizedDraft({
    request_id: requestId,
    draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id,
    actor: ACTOR,
  });
  const second = await service.sendAuthorizedDraft({
    request_id: requestId,
    draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id,
    actor: ACTOR,
  });

  // The one property that matters more than any other in this file.
  assert.equal(sent.length, 1);
  assert.equal(second.replayed, true);
  assert.equal(second.delivery.delivery_id, first.delivery.delivery_id);
});

test("the same request id against a different draft is a conflict", async (t) => {
  const fx = fixture(t);
  const first = await approvedDraft(fx);
  const second = await approvedDraft(fx);
  const sent = [];
  const service = deliveryService(fx, { session: workingSession(sent) });
  const requestId = newPublicId("req");

  await service.sendAuthorizedDraft({
    request_id: requestId,
    draft_id: first.draft.draft_id,
    approval_request_id: first.preview.approval_request_id,
    actor: ACTOR,
  });
  await assert.rejects(
    () => service.sendAuthorizedDraft({
      request_id: requestId,
      draft_id: second.draft.draft_id,
      approval_request_id: second.preview.approval_request_id,
      actor: ACTOR,
    }),
    (error) => error.code === "DRAFT_DELIVERY_REQUEST_CONFLICT",
  );
  assert.equal(sent.length, 1);
});

test("a send that fails before any remote call is recorded as not sent", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const service = deliveryService(fx, {
    session: {
      async init() {
        throw new Error("no session");
      },
      async sendMail() {
        throw new Error("must not be reached");
      },
    },
  });

  const result = await service.sendAuthorizedDraft({
    request_id: newPublicId("req"),
    draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id,
    actor: ACTOR,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.delivery.stage, "not_sent");
  // Positive evidence that nothing reached the server, which is what makes a
  // later resend defensible rather than a guess.
  assert.equal(result.server_accepted, false);
});

test("a send whose transport fails is unknown, never not sent", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const service = deliveryService(fx, { session: failingSendSession() });

  const result = await service.sendAuthorizedDraft({
    request_id: newPublicId("req"),
    draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id,
    actor: ACTOR,
  });

  // The transport may have delivered before it failed. Reporting `not_sent`
  // here is what would produce a duplicate mail to a real person.
  assert.equal(result.delivery.stage, "unknown");
});

test("an attempt reaches remote_started durably before the call is made", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const seen = [];
  const service = deliveryService(fx, {
    session: {
      async init() {},
      async sendMail() {
        // At this instant the process could die. Whatever the database says
        // now is exactly what recovery will see.
        seen.push(fx.attempts.listRecoveryPending().map((row) => row.stage));
        return { mid: "sent-api-mid", msid: "1" };
      },
    },
  });

  await service.sendAuthorizedDraft({
    request_id: newPublicId("req"),
    draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id,
    actor: ACTOR,
  });
  assert.deepEqual(seen, [["remote_started"]]);
});

test("reconciliation that cannot read the server concludes nothing", async (t) => {
  const fx = fixture(t);
  const sent = await acceptedAttempt(fx);

  const reconciled = await reconcileDelivery({
    db: fx.db,
    attemptsService: fx.attempts,
    deliveryId: sent.delivery.delivery_id,
    sessionFactory: () => ({
      async init() {},
      async readMessage() {
        throw new Error("untrusted provider diagnostic");
      },
    }),
  });

  assert.equal(reconciled.reconciled, false);
  assert.equal(reconciled.reason, "server_read_failed");
  assert.equal(reconciled.detail, "coremail_read_failed");
  // An accepted attempt already has positive evidence; a failed read adds
  // nothing and takes nothing away.
  assert.equal(reconciled.delivery.stage, "accepted");
  assert.match(reconciled.note, /does not mean the message was not sent/i);
});

test("reconciliation refuses to conclude from an empty read", async (t) => {
  const fx = fixture(t);
  const sent = await acceptedAttempt(fx);

  let reads = 0;
  const reconciled = await reconcileDelivery({
    db: fx.db,
    attemptsService: fx.attempts,
    deliveryId: sent.delivery.delivery_id,
    sessionFactory: () => ({
      async init() {},
      async readMessage() {
        reads += 1;
        return null;
      },
    }),
  });

  assert.equal(reconciled.reconciled, false);
  assert.equal(reconciled.reason, "server_read_failed");
  assert.equal(reconciled.delivery.stage, "accepted");
  assert.equal(reads, 1);
});

test("reconciliation without a recorded server identifier asks nothing", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const service = deliveryService(fx, { session: failingSendSession() });
  const sent = await service.sendAuthorizedDraft({
    request_id: newPublicId("req"),
    draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id,
    actor: ACTOR,
  });

  // Nothing was recorded before the crash, so there is no identifier to ask
  // the server about and nothing to compare an answer against.
  const reconciled = await reconcileDelivery({
    db: fx.db,
    attemptsService: fx.attempts,
    deliveryId: sent.delivery.delivery_id,
    sessionFactory: () => ({
      async init() {},
      async readMessage() {
        throw new Error("should not be called");
      },
    }),
  });
  assert.equal(reconciled.reason, "no_server_identifier_recorded");
  assert.equal(reconciled.delivery.stage, "unknown");
});

test("reconciliation confirms a send the server does have", async (t) => {
  const fx = fixture(t);
  const sent = await acceptedAttempt(fx);
  assert.equal(sent.delivery.stage, "accepted");
  assert.equal(sent.delivery.server_api_mid, "sent-api-mid");

  const reconciled = await reconcileDelivery({
    db: fx.db,
    attemptsService: fx.attempts,
    deliveryId: sent.delivery.delivery_id,
    sessionFactory: () => ({
      async init() {},
      async readMessage() {
        return {
          mid: "sent-api-mid",
          messageId: "sent-rfc-id",
          subject: "Quarterly review",
          htmlBody: "<p>Please review.</p>",
        };
      },
    }),
  });

  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.delivery.stage, "verified");
});

const replyBinding = {
  subject: "Re: Quarterly review",
  mode: "reply",
  reply_to_api_mid: "target-api-mid",
  reply_target_rfc_message_id: "<target@example.test>",
};

const verifiedReply = {
  subject: "Re: Quarterly review",
  mid: "sent-api-mid",
  messageId: "<sent@example.test>",
  htmlBody: '<p>Please review.</p><blockquote class="ReferenceQuote">Original</blockquote>',
  inReplyTo: "<target@example.test>",
  references: "<target@example.test>",
};

async function reconcileRecordedDelivery(fx, { revision, message, initialStage = "accepted" }) {
  const { draft, preview } = await approvedDraft(fx, revision);
  fx.approvalService.claimForSend({ draft_id: draft.draft_id, actor: ACTOR });
  const attempt = fx.attempts.beginAttempt({
    request_id: newPublicId("req"),
    draft_id: draft.draft_id,
    revision_id: draft.revision_id,
    approval_request_id: preview.approval_request_id,
    content_hash: preview.content_hash,
    actor: ACTOR,
    owner_id: newPublicId("req"),
  });
  fx.grants.consumeForDelivery({
    request_id: preview.approval_request_id,
    draft_id: draft.draft_id,
    revision_id: draft.revision_id,
    content_hash: preview.content_hash,
    delivery_id: attempt.delivery_id,
  });
  fx.attempts.markRemoteStarted({ delivery_id: attempt.delivery_id });
  fx.attempts.advance({
    delivery_id: attempt.delivery_id,
    stage: initialStage,
    server_api_mid: "sent-api-mid",
    server_rfc_message_id: "<sent@example.test>",
  });
  const receipt = await reconcileDelivery({
    db: fx.db,
    attemptsService: fx.attempts,
    deliveryId: attempt.delivery_id,
    sessionFactory: () => ({
      async init() {},
      async readMessage(mid) {
        assert.equal(mid, "sent-api-mid");
        return message;
      },
    }),
  });
  return { receipt, attempt: fx.attempts.findByRequestId(attempt.request_id) };
}

test("a matching reply preserves the original delivery binding when reconciliation verifies it", async (t) => {
  const fx = fixture(t);
  const { receipt, attempt } = await reconcileRecordedDelivery(fx, {
    revision: replyBinding,
    message: verifiedReply,
  });
  assert.equal(receipt.reason, "verified_on_server");
  assert.equal(attempt.stage, "verified");
  assert.equal(attempt.verification.ok, true);
});

test("a readback without the recorded reply headers and quote does not settle an unknown attempt", async (t) => {
  const fx = fixture(t);
  const { receipt, attempt } = await reconcileRecordedDelivery(fx, {
    revision: replyBinding,
    message: { ...verifiedReply, inReplyTo: null, references: null, htmlBody: "<p>Please review.</p>" },
    initialStage: "unknown",
  });
  assert.equal(receipt.reconciled, false);
  assert.equal(receipt.reason, "found_on_server_unverified");
  assert.match(receipt.detail, /in_reply_to_mismatch/);
  assert.match(receipt.detail, /reference_quote_missing/);
  assert.equal(attempt.stage, "unknown");
});

test("reply verification cannot infer the target from the sent message when the original binding is absent", async (t) => {
  const fx = fixture(t);
  const { receipt, attempt } = await reconcileRecordedDelivery(fx, {
    revision: { ...replyBinding, reply_target_rfc_message_id: null },
    message: verifiedReply,
  });
  assert.equal(receipt.reason, "found_on_server_unverified");
  assert.match(receipt.detail, /reply_target_message_id_missing/);
  assert.equal(attempt.stage, "accepted");
});

test("expected attachments stay unverified without original upload and local materialization evidence", async (t) => {
  const fx = fixture(t);
  const resourceId = insertObjectResource(fx.db, {
    resource_id: newPublicId("rs"),
    object_hash: `sha256:${"a".repeat(64)}`,
    size_bytes: 42,
    display_name: "report.pdf",
  });
  const { receipt, attempt } = await reconcileRecordedDelivery(fx, {
    revision: { attachments: [resourceId] },
    message: {
      mid: "sent-api-mid",
      messageId: "<sent@example.test>",
      htmlBody: "<p>Please review.</p>",
      attachments: [{ id: "server-report", filename: "report.pdf", contentLength: 42 }],
    },
  });
  assert.equal(receipt.reason, "found_on_server_unverified");
  assert.match(receipt.detail, /attachment_localization_pending/);
  assert.equal(attempt.stage, "accepted");
});

test("a message on the server with the wrong identity is not accepted", async (t) => {
  const fx = fixture(t);
  const sent = await acceptedAttempt(fx);

  const reconciled = await reconcileDelivery({
    db: fx.db,
    attemptsService: fx.attempts,
    deliveryId: sent.delivery.delivery_id,
    sessionFactory: () => ({
      async init() {},
      async readMessage() {
        return { mid: "a-completely-different-mid", messageId: "other@example" };
      },
    }),
  });

  assert.equal(reconciled.reconciled, false);
  assert.equal(reconciled.reason, "server_identity_mismatch");
  assert.equal(reconciled.delivery.stage, "accepted");
});

test("a verified attempt with its original local projection is never reconciled again", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const sent = [];
  const service = deliveryService(fx, {
    session: workingSession(sent),
    verifyAndPersist: async () => {
      fx.db.prepare("INSERT INTO emails (message_id, api_mid, subject, direction) VALUES (?, ?, 'Quarterly review', 'outbound')")
        .run("sent-rfc-id", "sent-api-mid");
      return { ok: true, message: { mid: "sent-api-mid", messageId: "sent-rfc-id" } };
    },
  });
  const result = await service.sendAuthorizedDraft({
    request_id: newPublicId("req"),
    draft_id: draft.draft_id,
    approval_request_id: preview.approval_request_id,
    actor: ACTOR,
  });

  const reconciled = await reconcileDelivery({
    db: fx.db,
    attemptsService: fx.attempts,
    deliveryId: result.delivery.delivery_id,
    sessionFactory: () => ({
      async init() {
        throw new Error("must not be called");
      },
    }),
  });
  assert.equal(reconciled.reconciled, false);
  assert.equal(reconciled.reason, "stage_verified_needs_no_reconciliation");
  assert.equal(sent.length, 1);
});

test("a second preview or send after an unknown outcome points to the first attempt", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  let submissions = 0;
  const service = deliveryService(fx, { session: {
    async init() {},
    async sendMail() { submissions += 1; throw new Error("no response from submit"); },
  } });
  const input = {
    draft_id: draft.draft_id, actor: ACTOR,
    approval_request_id: preview.approval_request_id, request_id: newPublicId("req"),
  };
  const first = await service.sendAuthorizedDraft(input);
  assert.equal(first.delivery.stage, "unknown");
  assert.equal((await service.sendAuthorizedDraft(input)).delivery.delivery_id, first.delivery.delivery_id);

  const isBlocked = (error) => {
    assert.equal(error.code, "DRAFT_DELIVERY_ALREADY_ATTEMPTED");
    assert.deepEqual({ ...error.details }, {
      delivery_id: first.delivery.delivery_id, draft_id: draft.draft_id,
      request_id: input.request_id, stage: "unknown",
    });
    return true;
  };
  assert.throws(() => fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id, actor: ACTOR, request_id: newPublicId("req"),
  }), isBlocked);
  await assert.rejects(service.sendAuthorizedDraft({ ...input, request_id: newPublicId("req") }), isBlocked);
  assert.equal(submissions, 1);
});

test("a provably not-sent attempt can be followed by another human approval", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const first = await deliveryService(fx, { session: {
    async init() { throw new Error("no session"); },
  } }).sendAuthorizedDraft({
    draft_id: draft.draft_id, actor: ACTOR, approval_request_id: preview.approval_request_id, request_id: newPublicId("req"),
  });
  assert.equal(first.delivery.stage, "not_sent");
  const next = fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id, actor: ACTOR, request_id: newPublicId("req"),
  });
  assert.equal(next.actionable, true);
  fx.grants.approveFromLocalUi({
    request_id: next.approval_request_id, draft_id: draft.draft_id,
    expected_revision_id: next.revision_id, expected_content_hash: next.content_hash, approved_by: "local_user",
  });
  const sent = [];
  const verified = await deliveryService(fx, { session: workingSession(sent) }).sendAuthorizedDraft({
    draft_id: draft.draft_id, actor: ACTOR, approval_request_id: next.approval_request_id, request_id: newPublicId("req"),
  });
  assert.equal(verified.delivery.stage, "verified");
  assert.equal(sent.length, 1);
});

test("a superseded approval is unusable even when successive approvals share a clock value", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const draftId = draft.draft_id;
  const next = fx.grants.previewForApprovalRequest({ draft_id: draftId, actor: ACTOR, request_id: newPublicId("req") });
  const replay = () => fx.grants.previewForApprovalRequest({
    draft_id: draftId, actor: ACTOR, request_id: preview.approval_request_id,
  });
  assert.equal(replay().binding_current, false);
  assert.equal(next.actionable, true);
  fx.grants.approveFromLocalUi({
    request_id: next.approval_request_id, draft_id: draftId,
    expected_revision_id: next.revision_id, expected_content_hash: next.content_hash, approved_by: "local_user",
  });
  assert.equal(replay().binding_current, false);
  const sent = [];
  const service = deliveryService(fx, { session: workingSession(sent) });
  const input = { draft_id: draftId, actor: ACTOR, request_id: newPublicId("req") };
  await assert.rejects(service.sendAuthorizedDraft({ ...input, approval_request_id: preview.approval_request_id }),
    { code: "APPROVAL_REQUEST_SUPERSEDED" });
  assert.equal(sent.length, 0);
  await service.sendAuthorizedDraft({ ...input, approval_request_id: next.approval_request_id });
  assert.equal(sent.length, 1);
});

test("late acceptance evidence remains on the original attempt and can settle local delivery once", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const sent = [];
  const requestId = newPublicId("req");
  const result = await deliveryService(fx, {
    session: workingSession(sent),
    verifyAndPersist: async () => ({
      ok: false, attempts: 1, failures: ["reply_content_missing"],
      message: { mid: "sent-api-mid", messageId: "<late-evidence@example.test>" },
    }),
  }).sendAuthorizedDraft({
    draft_id: draft.draft_id, actor: ACTOR, approval_request_id: preview.approval_request_id, request_id: requestId,
  });
  assert.equal(result.status, "sent_unverified");
  const attempt = fx.attempts.findByRequestId(requestId);
  assert.equal(attempt.stage, "accepted");
  assert.equal(attempt.server_rfc_message_id, "<late-evidence@example.test>");
  assert.equal(attempt.safe_error_code, "DRAFT_DELIVERY_VERIFY_FAILED");
  assert.deepEqual(attempt.verification.failures, ["reply_content_missing"]);
  assert.throws(() => fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id, actor: ACTOR, request_id: newPublicId("req"),
  }), { code: "DRAFT_DELIVERY_ALREADY_ATTEMPTED" });

  let reads = 0;
  const input = { db: fx.db, attemptsService: fx.attempts, deliveryId: attempt.delivery_id, sessionFactory: () => ({
    async init() {},
    async readMessage(mid) {
      reads += 1;
      return { mid, messageId: "<late-evidence@example.test>", subject: "Quarterly review", htmlBody: "<p>Please review.</p>" };
    },
  }) };
  const reconciled = await reconcileDelivery(input);
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.delivery.stage, "verified");
  assert.equal(reconciled.delivery.safe_error_code, null);
  assert.equal((await reconcileDelivery(input)).reconciled, false);
  assert.equal(reads, 1);
  assert.equal(sent.length, 1);
  assert.equal(fx.draftService.getDraft(draft.draft_id).status, "sent");
  assert.equal(fx.db.prepare("SELECT count(*) AS n FROM emails WHERE direction = 'outbound'").get().n, 1);
  assert.equal(fx.draftService.listEvents(draft.draft_id).data.filter((event) => event.event_type === "sent").length, 1);
});

test("a local persistence failure rolls back the sent projection, draft and attempt together", async (t) => {
  const fx = fixture(t);
  const sent = await acceptedAttempt(fx);
  fx.db.exec(`CREATE TRIGGER refuse_settlement BEFORE UPDATE ON mail_drafts
    WHEN NEW.status = 'sent' BEGIN SELECT RAISE(ABORT, 'test settlement failure'); END`);
  await assert.rejects(reconcileDelivery({
    db: fx.db, attemptsService: fx.attempts, deliveryId: sent.delivery.delivery_id, sessionFactory: () => ({
      async init() {},
      async readMessage(mid) {
        return { mid, messageId: "<must-roll-back@example.test>", subject: "Quarterly review", htmlBody: "<p>Please review.</p>" };
      },
    }),
  }), { code: "DRAFT_STORAGE_ERROR" });
  assert.equal(fx.attempts.getAttempt(sent.delivery.delivery_id).stage, "accepted");
  assert.equal(fx.draftService.getDraft(sent.delivery.draft_id).status, "sent_unverified");
  assert.equal(fx.db.prepare("SELECT count(*) AS n FROM emails WHERE direction = 'outbound'").get().n, 0);
});

test("readback cannot attach an original attempt to a different local message identity", async (t) => {
  const fx = fixture(t);
  const sent = await acceptedAttempt(fx);
  fx.db.prepare("UPDATE mail_drafts SET sent_api_mid = ? WHERE draft_id = ?")
    .run("a-different-local-mid", sent.delivery.draft_id);
  const result = await reconcileDelivery({
    db: fx.db, attemptsService: fx.attempts, deliveryId: sent.delivery.delivery_id, sessionFactory: () => ({
      async init() {},
      async readMessage(mid) {
        return { mid, messageId: "<original@example.test>", subject: "Quarterly review", htmlBody: "<p>Please review.</p>" };
      },
    }),
  });
  assert.equal(result.reconciled, false);
  assert.equal(result.reason, "local_identity_mismatch");
  assert.equal(fx.attempts.getAttempt(sent.delivery.delivery_id).stage, "accepted");
  assert.equal(fx.db.prepare("SELECT count(*) AS n FROM emails").get().n, 0);
});

test("an original sender finishing after reconciliation preserves the committed result", async (t) => {
  const fx = fixture(t);
  const { draft, preview } = await approvedDraft(fx);
  const sent = [];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const requestId = newPublicId("req");
  const service = deliveryService(fx, {
    session: workingSession(sent),
    verifyAndPersist: async () => {
      entered.resolve();
      await release.promise;
      return { ok: false, failures: ["readback_failed"] };
    },
  });
  const original = service.sendAuthorizedDraft({
    draft_id: draft.draft_id, actor: ACTOR, approval_request_id: preview.approval_request_id, request_id: requestId,
  });
  await entered.promise;
  try {
    const attempt = fx.attempts.findByRequestId(requestId);
    assert.equal(attempt.stage, "accepted");
    const reconciled = await reconcileDelivery({
      db: fx.db, attemptsService: fx.attempts, deliveryId: attempt.delivery_id, sessionFactory: () => ({
        async init() {},
        async readMessage(mid) {
          return { mid, messageId: "<race@example.test>", subject: "Quarterly review", htmlBody: "<p>Please review.</p>" };
        },
      }),
    });
    assert.equal(reconciled.reconciled, true);
  } finally {
    release.resolve();
  }
  const returned = await original;
  assert.equal(returned.status, "sent");
  assert.equal(returned.verified, true);
  assert.equal(returned.delivery.stage, "verified");
  assert.equal(sent.length, 1);
  assert.equal(fx.draftService.listEvents(draft.draft_id).data.filter((event) => event.event_type === "sent").length, 1);
});
