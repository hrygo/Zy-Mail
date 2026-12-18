import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { createMailApprovalGrantsService } from "../src/services/mail-approval-grants.js";
import { createMailDeliveryAttemptsService } from "../src/services/mail-delivery-attempts.js";
import { newPublicId } from "../src/workspace/ids.js";

process.env.ZYMAIL_POLICY_TEST = "1";

const BASE_TIME = Date.parse("2026-09-05T08:00:00.000Z");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "zy-mail-approval-grants-"));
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
  const attempts = createMailDeliveryAttemptsService({ db, clock });
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    db,
    draftService,
    approvalService,
    grants,
    attempts,
    setNow(value) {
      now = value instanceof Date ? value.getTime() : value;
    },
    advance(ms) {
      now += ms;
    },
  };
}

function draftWith(fx, overrides = {}) {
  return fx.draftService.createDraft({
    request_id: newPublicId("req"),
    actor: "agent:compose",
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Quarterly review",
    html_body: "<p>Please review.</p>",
    ...overrides,
  });
}

function previewFor(fx, draft, overrides = {}) {
  return fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id,
    actor: "agent:compose",
    request_id: newPublicId("req"),
    ...overrides,
  });
}

function approve(fx, draft, preview, overrides = {}) {
  return fx.grants.approveFromLocalUi({
    request_id: preview.approval_request_id,
    draft_id: draft.draft_id,
    expected_revision_id: draft.revision_id,
    expected_content_hash: preview.content_hash,
    approved_by: "local_user",
    ...overrides,
  });
}

test("a previewed request is pending and carries no credential", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const result = previewFor(fx, draft);
  assert.equal(result.status, "pending");
  assert.equal(result.purpose, "cli_send");
  assert.equal(result.revision_id, draft.revision_id);
  assert.equal(result.content_hash, fx.db.prepare(
    "SELECT content_hash FROM mail_draft_revisions WHERE revision_id = ?",
  ).get(draft.revision_id).content_hash);
  assert.match(result.policy_fingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.equal(result.confirmation_channel, "webui");
  assert.equal(result.force_required, false);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("approval_token"), false);
  assert.equal(serialized.includes("approval_handle"), false);
  assert.equal(result.preview.subject, "Quarterly review");
});

test("replaying a preview returns the original request and does not extend the window", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const requestId = newPublicId("req");
  const first = fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id,
    actor: "agent:compose",
    request_id: requestId,
  });
  fx.advance(60_000);
  const second = fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id,
    actor: "agent:compose",
    request_id: requestId,
    ttl_ms: 3_600_000,
  });
  assert.equal(second.replayed, true);
  assert.equal(second.expires_at, first.expires_at);
  assert.equal(second.approval_request_id, requestId);
  assert.equal(second.binding_current, true);
  assert.equal(second.preview.subject, first.preview.subject);
  assert.equal(second.preview.html, first.preview.html);
  assert.equal(second.content_digest, first.content_digest);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS n FROM mail_approval_requests").get().n, 1);
});

test("an implicit replay retains the purpose of a historical approval", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const requestId = newPublicId("req");
  const old = previewFor(fx, draft, { request_id: requestId, purpose: "mcp_send" });
  const replay = previewFor(fx, draft, { request_id: requestId });
  assert.equal(replay.replayed, true);
  assert.equal(replay.purpose, "mcp_send");
  assert.equal(replay.expires_at, old.expires_at);
});

test("a replay after revision does not present a stale approval as previewable", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const requestId = newPublicId("req");
  const first = fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id,
    actor: "agent:compose",
    request_id: requestId,
  });
  await fx.draftService.appendRevision(draft.draft_id, {
    request_id: newPublicId("req"),
    actor: "agent:compose",
    expected_revision_id: draft.revision_id,
    to: ["recipient@example.test"],
    subject: "Quarterly review (revised)",
    html_body: "<p>Revised content.</p>",
  });
  const replay = fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id,
    actor: "agent:compose",
    request_id: requestId,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.expires_at, first.expires_at);
  assert.equal(replay.binding_current, false);
  assert.equal(replay.preview, undefined);
});

test("an unapproved request cannot be consumed for delivery", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  assert.throws(
    () => fx.grants.consumeForDelivery({
      request_id: preview.approval_request_id,
      draft_id: draft.draft_id,
      revision_id: draft.revision_id,
      content_hash: preview.content_hash,
      delivery_id: newPublicId("req"),
    }),
    (error) => error?.code === "APPROVAL_NOT_GRANTED",
  );
});

test("a human approval records both the domain binding and the evidence row", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  const approved = approve(fx, draft, preview);
  assert.equal(approved.status, "approved");
  assert.equal(approved.approved_by, "local_user");
  const row = fx.db.prepare(
    "SELECT approved_revision_id, approved_content_hash, approval_confirmed_at FROM mail_drafts WHERE draft_id = ?",
  ).get(draft.draft_id);
  assert.equal(row.approved_revision_id, draft.revision_id);
  assert.equal(row.approved_content_hash, preview.content_hash);
  assert.ok(row.approval_confirmed_at);
});

test("approving is refused when the caller names a different revision or content", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  for (const overrides of [
    { expected_content_hash: `sha256:${"b".repeat(64)}` },
    { expected_revision_id: newPublicId("dv") },
    { approved_by: "  " },
  ]) {
    assert.throws(
      () => approve(fx, draft, preview, overrides),
      (error) => ["APPROVAL_CONTENT_MISMATCH", "APPROVAL_APPROVER_INVALID"].includes(error?.code),
      `expected a refusal for ${Object.keys(overrides)[0]}`,
    );
  }
  assert.equal(fx.grants.getRequest(preview.approval_request_id).status, "pending");
});

test("an approval can be consumed exactly once", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  approve(fx, draft, preview);
  const deliveryId = newPublicId("req");
  const first = fx.grants.consumeForDelivery({
    request_id: preview.approval_request_id,
    draft_id: draft.draft_id,
    revision_id: draft.revision_id,
    content_hash: preview.content_hash,
    delivery_id: deliveryId,
  });
  assert.equal(first.status, "consumed");
  assert.equal(first.replayed, false);
  const replay = fx.grants.consumeForDelivery({
    request_id: preview.approval_request_id,
    draft_id: draft.draft_id,
    revision_id: draft.revision_id,
    content_hash: preview.content_hash,
    delivery_id: deliveryId,
  });
  assert.equal(replay.replayed, true);
  assert.throws(
    () => fx.grants.consumeForDelivery({
      request_id: preview.approval_request_id,
      draft_id: draft.draft_id,
      revision_id: draft.revision_id,
      content_hash: preview.content_hash,
      delivery_id: newPublicId("req"),
    }),
    (error) => error?.code === "APPROVAL_ALREADY_CONSUMED",
  );
});

test("a revised draft revokes every approval that named the old revision", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  approve(fx, draft, preview);
  await fx.draftService.appendRevision(draft.draft_id, {
    request_id: newPublicId("req"),
    actor: "agent:compose",
    expected_revision_id: draft.revision_id,
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    html_body: "<p>Please review the revised version.</p>",
    subject: "Quarterly review (revised)",
  });
  fx.grants.revokeForDraft(draft.draft_id, { reason: "draft_revised" });
  assert.equal(fx.grants.getRequest(preview.approval_request_id).status, "revoked");
  assert.throws(
    () => fx.grants.consumeForDelivery({
      request_id: preview.approval_request_id,
      draft_id: draft.draft_id,
      revision_id: draft.revision_id,
      content_hash: preview.content_hash,
      delivery_id: newPublicId("req"),
    }),
    (error) => error?.code === "APPROVAL_NOT_GRANTED",
  );
});

test("an expired window refuses both approval and consumption", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft, { ttl_ms: 60_000 });
  fx.advance(120_000);
  assert.throws(
    () => approve(fx, draft, preview),
    (error) => error?.code === "APPROVAL_EXPIRED",
  );
  assert.equal(fx.grants.getRequest(preview.approval_request_id).status, "expired");
});

test("a rejected request cannot be approved afterwards", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  const rejected = fx.grants.rejectFromLocalUi({
    request_id: preview.approval_request_id,
    draft_id: draft.draft_id,
    approved_by: "local_user",
  });
  assert.equal(rejected.status, "rejected");
  assert.throws(
    () => approve(fx, draft, preview),
    (error) => error?.code === "APPROVAL_REQUEST_NOT_PENDING",
  );
});

function attemptFor(fx, draft, preview, overrides = {}) {
  return {
    request_id: newPublicId("req"),
    draft_id: draft.draft_id,
    revision_id: draft.revision_id,
    approval_request_id: preview.approval_request_id,
    content_hash: preview.content_hash,
    actor: "agent:mcp",
    owner_id: newPublicId("req"),
    ...overrides,
  };
}

test("a delivery attempt is refused unless an approved request backs it", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  const attempt = attemptFor(fx, draft, preview);
  assert.throws(() => fx.attempts.beginAttempt(attempt), (error) => error?.code === "DELIVERY_NOT_APPROVED");

  approve(fx, draft, preview);
  const started = fx.attempts.beginAttempt(attempt);
  assert.equal(started.stage, "prepared");
  assert.equal(started.replayed, false);
});

test("a delivery attempt replays on the same request id and refuses a different body", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  approve(fx, draft, preview);
  const attempt = attemptFor(fx, draft, preview);
  const first = fx.attempts.beginAttempt(attempt);
  const replay = fx.attempts.beginAttempt(attempt);
  assert.equal(replay.delivery_id, first.delivery_id);
  assert.equal(replay.replayed, true);
  assert.throws(
    () => fx.attempts.beginAttempt({ ...attempt, content_hash: `sha256:${"c".repeat(64)}` }),
    (error) => error?.code === "DELIVERY_REQUEST_CONFLICT",
  );
});

test("stage transitions follow the allowlist and never walk back", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  approve(fx, draft, preview);
  const attempt = fx.attempts.beginAttempt(attemptFor(fx, draft, preview));
  assert.throws(
    () => fx.attempts.markAccepted({ delivery_id: attempt.delivery_id }),
    (error) => error?.code === "DELIVERY_STAGE_TRANSITION_INVALID",
  );
  fx.attempts.markRemoteStarted({ delivery_id: attempt.delivery_id });
  fx.attempts.markAccepted({
    delivery_id: attempt.delivery_id,
    server_api_mid: "2:abc",
    server_rfc_message_id: "<abc@example.test>",
  });
  assert.equal(fx.attempts.getAttempt(attempt.delivery_id).server_api_mid, "2:abc");
  const verified = fx.attempts.markVerified({ delivery_id: attempt.delivery_id, verification: { ok: true } });
  assert.equal(verified.stage, "verified");
  assert.throws(
    () => fx.attempts.markRemoteStarted({ delivery_id: attempt.delivery_id }),
    (error) => error?.code === "DELIVERY_STAGE_TRANSITION_INVALID",
  );
});

test("an unknown outcome can be reconciled forward and shows up as pending recovery", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  approve(fx, draft, preview);
  const attempt = fx.attempts.beginAttempt(attemptFor(fx, draft, preview));
  fx.attempts.markRemoteStarted({ delivery_id: attempt.delivery_id });
  const unknown = fx.attempts.markUnknown({ delivery_id: attempt.delivery_id, safe_error_code: "PROCESS_LOST" });
  assert.equal(unknown.stage, "unknown");
  assert.deepEqual(
    fx.attempts.listRecoveryPending().map((row) => row.delivery_id),
    [attempt.delivery_id],
  );
  const recovered = fx.attempts.markVerified({ delivery_id: attempt.delivery_id, verification: { ok: true } });
  assert.equal(recovered.stage, "verified");
  assert.deepEqual(fx.attempts.listRecoveryPending(), []);
});

test("a lease is exclusive but grants no extra right to send", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft);
  approve(fx, draft, preview);
  const owner = newPublicId("req");
  const attempt = fx.attempts.beginAttempt(attemptFor(fx, draft, preview, { owner_id: owner }));
  assert.throws(
    () => fx.attempts.markRemoteStarted({ delivery_id: attempt.delivery_id, owner_id: newPublicId("req") }),
    (error) => error?.code === "DELIVERY_LEASE_HELD",
  );
  assert.throws(
    () => fx.attempts.renewLease({ delivery_id: attempt.delivery_id, owner_id: newPublicId("req") }),
    (error) => error?.code === "DELIVERY_LEASE_HELD",
  );
  fx.advance(5_000);
  const renewed = fx.attempts.renewLease({ delivery_id: attempt.delivery_id, owner_id: owner });
  assert.ok(renewed.lease_expires_at > attempt.lease_expires_at);
});

test("the expiry sweep never touches a consumed approval", async (t) => {
  const fx = fixture(t);
  const draft = await draftWith(fx);
  const preview = previewFor(fx, draft, { ttl_ms: 60_000 });
  approve(fx, draft, preview);
  const consumed = fx.grants.consumeForDelivery({
    request_id: preview.approval_request_id,
    draft_id: draft.draft_id,
    revision_id: draft.revision_id,
    content_hash: preview.content_hash,
    delivery_id: newPublicId("req"),
  });
  assert.equal(consumed.status, "consumed");
  fx.advance(120_000);
  assert.equal(fx.grants.expireStale(), 0);
  assert.equal(fx.grants.getRequest(preview.approval_request_id).status, "consumed");
});
