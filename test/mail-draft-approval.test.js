import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createResourceTestDb, insertObjectResource } from "./helpers/v2-resource-fixtures.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { WorkspaceError } from "../src/workspace/errors.js";
import { newPublicId } from "../src/workspace/ids.js";

process.env.ZYMAIL_POLICY_TEST = "1";

const BASE_TIME = Date.parse("2026-09-05T08:00:00.000Z");
const HASH = (letter) => `sha256:${letter.repeat(64)}`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "zy-mail-draft-approval-"));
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
  return {
    db,
    draftService,
    approvalService,
    setNow(value) {
      now = value instanceof Date ? value.getTime() : value;
    },
  };
}

function draftRequest(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "local_user",
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Quarterly review",
    html_body: "<p>Please review the attached report.</p>",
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
  const attachmentResult = db.prepare(`INSERT INTO attachments
    (email_id, filename, mime_type, size, resource_id, object_hash)
    VALUES (?, ?, ?, ?, ?, ?)`).run(emailId, filename, mediaType, size, resourceId, contentHash);
  return { resource_id: resourceId, attachment_id: Number(attachmentResult.lastInsertRowid), filename, size, content_hash: contentHash, media_type: mediaType };
}

function eventRows(db, draftId) {
  return db.prepare(`SELECT event_type, payload_json, revision_id, actor
    FROM mail_draft_events WHERE draft_id = ? ORDER BY rowid ASC`).all(draftId);
}

function assertWorkspaceError(error, code, status = 409) {
  assert.ok(error instanceof WorkspaceError);
  assert.equal(error.code, code);
  assert.equal(error.status, status);
  return true;
}

test("preview binds the exact revision and attachment metadata while exposing a safe preview", async (t) => {
  const { db, draftService, approvalService } = fixture(t);
  const attachment = createManagedAttachment(db);
  const created = await draftService.createDraft(draftRequest({ attachments: [attachment.resource_id] }));

  const before = {
    emails: db.prepare("SELECT COUNT(*) AS count FROM emails").get().count,
    attachments: db.prepare("SELECT COUNT(*) AS count FROM attachments").get().count,
    resources: db.prepare("SELECT COUNT(*) AS count FROM workspace_resources").get().count,
    revisions: db.prepare("SELECT COUNT(*) AS count FROM mail_draft_revisions").get().count,
    revisionAttachments: db.prepare("SELECT COUNT(*) AS count FROM mail_draft_revision_attachments").get().count,
  };
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user", ttl_ms: 30_000 });

  assert.equal(preview.draft_id, created.draft_id);
  assert.equal(preview.status, "awaiting_confirmation");
  assert.equal(preview.revision_id, created.current_revision.revision_id);
  assert.equal(preview.content_hash, created.current_revision.content_hash);
  assert.equal(preview.expires_at, "2026-09-05T08:00:30.000Z");
  assert.equal(preview.approval_expires_at, preview.expires_at);
  assert.match(preview.approval_token, /^zat_v1_[A-Za-z0-9_-]{32,}$/);
  assert.deepEqual(preview.preview.attachments, [{ filename: "report.pdf", size: 42, media_type: "application/pdf" }]);
  assert.equal(Object.hasOwn(preview.preview.attachments[0], "resource_id"), false);
  assert.equal(Object.hasOwn(preview.preview.attachments[0], "content_hash"), false);

  const persisted = db.prepare(`SELECT status, current_revision_id, approved_revision_id,
      approved_content_hash, approval_expires_at, approval_confirmed_at
    FROM mail_drafts WHERE draft_id = ?`).get(created.draft_id);
  assert.deepEqual({ ...persisted }, {
    status: "awaiting_confirmation",
    current_revision_id: created.current_revision.revision_id,
    approved_revision_id: created.current_revision.revision_id,
    approved_content_hash: created.current_revision.content_hash,
    approval_expires_at: preview.expires_at,
    approval_confirmed_at: null,
  });
  const events = eventRows(db, created.draft_id);
  assert.deepEqual(events.map((row) => row.event_type), ["created", "approval_requested"]);
  const eventText = events.map((row) => row.payload_json).join(" ");
  assert.doesNotMatch(eventText, /zat_v1_|\/private\/|object_key|path|token/i);
  assert.deepEqual({
    emails: db.prepare("SELECT COUNT(*) AS count FROM emails").get().count,
    attachments: db.prepare("SELECT COUNT(*) AS count FROM attachments").get().count,
    resources: db.prepare("SELECT COUNT(*) AS count FROM workspace_resources").get().count,
    revisions: db.prepare("SELECT COUNT(*) AS count FROM mail_draft_revisions").get().count,
    revisionAttachments: db.prepare("SELECT COUNT(*) AS count FROM mail_draft_revision_attachments").get().count,
  }, before);
});

test("re-preview of an awaiting_confirmation draft reissues a usable approval", async (t) => {
  const { db, draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(draftRequest());
  const first = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });

  const second = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });

  assert.equal(first.status, "awaiting_confirmation");
  assert.equal(second.status, "awaiting_confirmation");
  assert.equal(second.revision_id, created.current_revision.revision_id);
  assert.equal(second.content_hash, created.current_revision.content_hash);
  assert.notEqual(second.approval_token, first.approval_token);
  assert.deepEqual(
    eventRows(db, created.draft_id).map((row) => row.event_type),
    ["created", "approval_requested", "approval_requested"],
  );
  const persisted = db.prepare(`SELECT status, approved_revision_id, approved_content_hash, approval_confirmed_at
    FROM mail_drafts WHERE draft_id = ?`).get(created.draft_id);
  assert.deepEqual({ ...persisted }, {
    status: "awaiting_confirmation",
    approved_revision_id: created.current_revision.revision_id,
    approved_content_hash: created.current_revision.content_hash,
    approval_confirmed_at: null,
  });

  const confirmed = approvalService.confirm({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: second.approval_token,
  });
  assert.equal(confirmed.status, "awaiting_confirmation");
  assert.equal(confirmed.revision_id, created.current_revision.revision_id);
});

test("confirm rejects a changed immutable revision and does not consume its token", async (t) => {
  const { db, draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(draftRequest());
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  const revised = await draftService.appendRevision(created.draft_id, draftRequest({
    request_id: newPublicId("req"),
    expected_revision_id: created.current_revision.revision_id,
    subject: "Changed after preview",
  }));

  assert.throws(
    () => approvalService.confirm({ draft_id: created.draft_id, actor: "local_user", approval_token: preview.approval_token }),
    (error) => assertWorkspaceError(error, "DRAFT_APPROVAL_NOT_PENDING"),
  );
  assert.equal(db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(created.draft_id).status, "draft");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_draft_events WHERE draft_id = ? AND event_type = 'approval_confirmed'").get(created.draft_id).count, 0);

  const secondPreview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  const confirmed = approvalService.confirm({ draft_id: created.draft_id, actor: "local_user", approval_token: secondPreview.approval_token });
  assert.equal(confirmed.revision_id, revised.current_revision.revision_id);
});

test("confirm consumes one token, enforces expiry, and returns the immutable request", async (t) => {
  const { db, draftService, approvalService, setNow } = fixture(t);
  const created = await draftService.createDraft(draftRequest());
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user", ttl_ms: 1_000 });
  const confirmed = approvalService.confirm({ draft_id: created.draft_id, actor: "local_user", approval_token: preview.approval_token });
  assert.equal(confirmed.status, "awaiting_confirmation");
  assert.equal(confirmed.send_request.mode, "new");
  assert.equal(confirmed.send_request.replyTo, undefined);
  assert.deepEqual(confirmed.send_request.attachments, []);
  assert.equal(Object.hasOwn(confirmed, "approval_token"), false);
  assert.equal(Object.hasOwn(confirmed.send_request, "path"), false);
  assert.deepEqual(eventRows(db, created.draft_id).map((row) => row.event_type), ["created", "approval_requested", "approval_confirmed"]);

  db.prepare("UPDATE mail_drafts SET approval_confirmed_at = NULL WHERE draft_id = ?").run(created.draft_id);
  assert.throws(
    () => approvalService.confirm({ draft_id: created.draft_id, actor: "local_user", approval_token: preview.approval_token }),
    (error) => error.code === "APPROVAL_TOKEN_INVALID" && error instanceof WorkspaceError && error.status === 409,
  );

  const expiredDraft = await draftService.createDraft(draftRequest({ subject: "Expiry" }));
  const expiredPreview = approvalService.preview({ draft_id: expiredDraft.draft_id, actor: "local_user", ttl_ms: 1_000 });
  setNow(BASE_TIME + 1_001);
  assert.throws(
    () => approvalService.confirm({ draft_id: expiredDraft.draft_id, actor: "local_user", approval_token: expiredPreview.approval_token }),
    (error) => assertWorkspaceError(error, "DRAFT_APPROVAL_EXPIRED"),
  );
  assert.equal(db.prepare("SELECT status, approval_confirmed_at FROM mail_drafts WHERE draft_id = ?").get(expiredDraft.draft_id).status, "awaiting_confirmation");
});

test("claim is a single confirmed transition and outcome settles exactly once", async (t) => {
  const { db, draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(draftRequest());
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  approvalService.confirm({ draft_id: created.draft_id, actor: "local_user", approval_token: preview.approval_token });
  const claim = approvalService.claimForSend({ draft_id: created.draft_id, actor: "local_user" });
  assert.equal(claim.status, "sending");
  assert.equal(claim.revision_id, created.current_revision.revision_id);
  assert.equal(claim.send_request.subject, "Quarterly review");
  assert.throws(
    () => approvalService.claimForSend({ draft_id: created.draft_id, actor: "local_user" }),
    (error) => assertWorkspaceError(error, "DRAFT_CLAIM_NOT_ALLOWED"),
  );

  const outcome = approvalService.recordOutcome({
    draft_id: created.draft_id,
    actor: "local_user",
    status: "sent_unverified",
    sent_api_mid: "api-mid-123",
    sent_rfc_message_id: "<rfc-123@example.test>",
    error_code: "VERIFY_TIMEOUT",
  });
  assert.equal(outcome.status, "sent_unverified");
  assert.equal(outcome.sent_api_mid, "api-mid-123");
  assert.equal(outcome.sent_rfc_message_id, "<rfc-123@example.test>");
  assert.equal(outcome.last_error_code, "VERIFY_TIMEOUT");
  assert.throws(
    () => approvalService.recordOutcome({
      draft_id: created.draft_id,
      actor: "local_user",
      status: "sent",
      sent_api_mid: "api-mid-456",
      sent_rfc_message_id: "<rfc-456@example.test>",
    }),
    (error) => assertWorkspaceError(error, "DRAFT_OUTCOME_NOT_ALLOWED"),
  );
  assert.deepEqual(eventRows(db, created.draft_id).map((row) => row.event_type), [
    "created", "approval_requested", "approval_confirmed", "sending", "sent_unverified",
  ]);
  const eventText = eventRows(db, created.draft_id).map((row) => row.payload_json).join(" ");
  assert.doesNotMatch(eventText, /zat_v1_|\/private\/|object_key|path|token/i);
});

test("verified sent outcomes require both server identifiers", async (t) => {
  const { db, draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(draftRequest());
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  approvalService.confirm({ draft_id: created.draft_id, actor: "local_user", approval_token: preview.approval_token });
  approvalService.claimForSend({ draft_id: created.draft_id, actor: "local_user" });

  assert.throws(
    () => approvalService.recordOutcome({
      draft_id: created.draft_id,
      actor: "local_user",
      status: "sent",
      sent_api_mid: "server-mid",
    }),
    (error) => assertWorkspaceError(error, "DRAFT_OUTCOME_FIELDS_INVALID", 400),
  );
  assert.equal(db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(created.draft_id).status, "sending");

  const outcome = approvalService.recordOutcome({
    draft_id: created.draft_id,
    actor: "local_user",
    status: "sent",
    sent_api_mid: "server-mid",
    sent_rfc_message_id: "<sent@example.test>",
  });
  assert.equal(outcome.status, "sent");
  assert.equal(outcome.sent_api_mid, "server-mid");
  assert.equal(outcome.sent_rfc_message_id, "<sent@example.test>");
});

test("reply approvals preserve the Coremail api_mid and never claim delivery", async (t) => {
  const { draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(draftRequest({
    mode: "reply",
    reply_to_api_mid: "api-mid-original",
    reply_target_rfc_message_id: "<original@example.test>",
  }));
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  assert.equal(preview.preview.mode, "reply");
  assert.equal(preview.preview.reply_to, "api-mid-original");
  const confirmed = approvalService.confirm({ draft_id: created.draft_id, actor: "local_user", approval_token: preview.approval_token });
  assert.equal(confirmed.send_request.mode, "reply");
  assert.equal(confirmed.send_request.replyTo, "api-mid-original");
  const claim = approvalService.claimForSend({ draft_id: created.draft_id, actor: "local_user" });
  assert.equal(claim.send_request.replyTo, "api-mid-original");
  assert.equal(claim.status, "sending");
});

test("strict input validation rejects unknown fields and unsafe outcome identifiers", async (t) => {
  const { draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(draftRequest());
  assert.throws(
    () => approvalService.preview({ draft_id: created.draft_id, actor: "local_user", unknown: true }),
    (error) => assertWorkspaceError(error, "DRAFT_INPUT_INVALID", 400),
  );
  assert.throws(
    () => approvalService.confirm({ draft_id: created.draft_id, actor: "local_user", approval_token: "bad", force: "yes" }),
    (error) => assertWorkspaceError(error, "DRAFT_INPUT_INVALID", 400),
  );
  assert.throws(
    () => approvalService.recordOutcome({ draft_id: created.draft_id, actor: "local_user", status: "failed", error_code: "../secret" }),
    (error) => assertWorkspaceError(error, "DRAFT_ERROR_CODE_INVALID", 400),
  );
});

test("unverified outcome persists readable failure reasons and closes leftover approvals", async (t) => {
  const { db, draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(draftRequest());
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  approvalService.confirm({ draft_id: created.draft_id, actor: "local_user", approval_token: preview.approval_token });
  approvalService.claimForSend({ draft_id: created.draft_id, actor: "local_user" });

  // Simulate leftover review requests (one pending, one approved) that are
  // still open when the send settles.
  const insertApproval = db.prepare(`INSERT INTO mail_approval_requests
    (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, 'cli_send', ?, ?, ?)`);
  for (const [requestId, status] of [["req_stale_pending_12345678", "pending"], ["req_approved_left_12345678", "approved"]]) {
    insertApproval.run(
      requestId,
      created.draft_id,
      created.current_revision.revision_id,
      created.current_revision.content_hash,
      "policy-fingerprint-fixture",
      "agent",
      status,
      new Date(BASE_TIME).toISOString(),
      new Date(BASE_TIME + 60_000).toISOString(),
    );
  }
  const before = db.prepare("SELECT status FROM mail_approval_requests WHERE draft_id = ? ORDER BY status").all(created.draft_id).map((row) => row.status);
  assert.deepEqual(before, ["approved", "pending"]);

  const outcome = approvalService.recordOutcome({
    draft_id: created.draft_id,
    actor: "local_user",
    status: "sent_unverified",
    sent_api_mid: "api-mid-123",
    sent_rfc_message_id: "<rfc-123@example.test>",
    error_code: "DRAFT_DELIVERY_VERIFY_FAILED",
    verification_failures: ["reply_content_missing", "reply_content_missing", "Not A Code", 42],
  });
  assert.equal(outcome.status, "sent_unverified");

  const after = db.prepare("SELECT status FROM mail_approval_requests WHERE draft_id = ? ORDER BY status").all(created.draft_id).map((row) => row.status);
  assert.deepEqual(after, ["expired", "expired"]);
  const events = eventRows(db, created.draft_id);
  const unverifiedEvent = events.find((row) => row.event_type === "sent_unverified");
  const payload = JSON.parse(unverifiedEvent.payload_json);
  assert.deepEqual(payload.verification_failures, ["reply_content_missing"]);
  assert.equal(payload.error_code, "DRAFT_DELIVERY_VERIFY_FAILED");
});
