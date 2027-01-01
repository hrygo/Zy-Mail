/**
 * The shared bounded read-only delivery query.
 *
 * These are the cases the send and replay paths depend on: an `unknown` stage
 * must never read as a send, a draft that predates the attempts table must not
 * be called "not sent", and a missing record must say out loud that it does
 * not prove non-delivery. They are service-level so both the CLI and the MCP
 * tool inherit them.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createAgentMailDeliveryQueryService } from "../src/services/agent-mail-delivery-query.js";
import { newPublicId } from "../src/workspace/ids.js";
import { createHash } from "node:crypto";

function seed(db, stage) {
  const draftId = newPublicId("dr");
  const revisionId = newPublicId("dv");
  const approvalId = newPublicId("req");
  const requestId = newPublicId("req");
  const deliveryId = newPublicId("req");
  const hash = `sha256:${createHash("sha256").update(`${stage}:${draftId}`).digest("hex")}`;
  const at = new Date().toISOString();
  db.prepare("INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at) VALUES (?, 1, 'sending', ?, ?)").run(draftId, at, at);
  db.prepare("INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, created_by, created_at) VALUES (?, ?, 1, ?, ?, '[]', '[]', 'subject', '<p>body</p>', 'new', 'agent:compose', ?)").run(revisionId, draftId, hash, JSON.stringify(["a@example.test"]), at);
  db.prepare("UPDATE mail_drafts SET current_revision_id = ?, approved_revision_id = ?, approved_content_hash = ? WHERE draft_id = ?").run(revisionId, revisionId, hash, draftId);
  db.prepare("INSERT INTO mail_approval_requests (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, approved_at, approved_by) VALUES (?, ?, ?, ?, 'test', 'agent:compose', 'mcp_send', 'approved', ?, ?, ?, 'local_user')").run(approvalId, draftId, revisionId, hash, at, at, at);
  db.prepare("INSERT INTO mail_delivery_attempts (delivery_id, request_id, draft_id, revision_id, approval_request_id, content_hash, actor, stage, created_at, updated_at, server_api_mid, server_rfc_message_id, safe_error_code, verification_json) VALUES (?, ?, ?, ?, ?, ?, 'agent:compose', ?, ?, ?, ?, ?, ?, ?)").run(
    deliveryId, requestId, draftId, revisionId, approvalId, hash, stage, at, at,
    ["accepted", "verified"].includes(stage) ? "api-mid" : null,
    stage === "verified" ? "<rfc@example.test>" : null,
    stage === "unknown" ? "DRAFT_DELIVERY_SEND_FAILED" : null,
    JSON.stringify({ ok: stage === "verified", attempts: 1, failures: [], message: { body: "SECRET" } }),
  );
  return { draftId, revisionId, requestId, deliveryId };
}

function service() {
  const db = createDatabase(":memory:");
  initSchema(db);
  return { db, query: createAgentMailDeliveryQueryService({ db }) };
}

describe("agent mail delivery query", () => {
  test("the three selectors resolve to the same object", () => {
    const { db, query } = service();
    const row = seed(db, "verified");
    const byDelivery = query.byDeliveryId(row.deliveryId);
    assert.deepEqual(byDelivery, query.byRequestId(row.requestId));
    assert.deepEqual(byDelivery, query.byDraftId(row.draftId));
    assert.equal(byDelivery.source, "attempt");
    assert.equal(byDelivery.stage, "verified");
  });

  test("server_accepted is three-valued and matches the shared stage table", () => {
    const { db, query } = service();
    const expected = { prepared: false, remote_started: null, accepted: true, verified: true, not_sent: false, unknown: null };
    for (const [stage, value] of Object.entries(expected)) {
      const row = seed(db, stage);
      assert.equal(query.byDeliveryId(row.deliveryId).server_accepted, value, stage);
    }
  });

  test("an unknown stage never reads as a positive send claim", () => {
    const { db, query } = service();
    const row = seed(db, "unknown");
    const dto = query.byDeliveryId(row.deliveryId);
    assert.equal(dto.server_accepted, null);
    assert.equal(dto.safe_error_code, "DRAFT_DELIVERY_SEND_FAILED");
  });

  test("the projection is an allowlist: no actor, hash, body or path", () => {
    const { db, query } = service();
    const row = seed(db, "verified");
    const dto = query.byDeliveryId(row.deliveryId);
    assert.deepEqual(Object.keys(dto).sort(), [
      "delivery_id", "draft_id", "draft_status", "request_id", "revision_id",
      "safe_error_code", "server_accepted", "server_api_mid",
      "server_rfc_message_id", "source", "stage", "updated_at", "verification",
    ]);
    const json = JSON.stringify(dto);
    for (const forbidden of ["agent:compose", "sha256:", "SECRET", "owner_id", "lease"]) {
      assert.ok(!json.includes(forbidden), `leaked ${forbidden}`);
    }
    // verification keeps only the three agent-facing fields
    assert.deepEqual(Object.keys(dto.verification).sort(), ["attempts", "failures", "ok"]);
  });

  test("a draft with no attempt is legacy_draft, never 'not sent'", () => {
    const { db, query } = service();
    const draftId = newPublicId("dr");
    const at = new Date().toISOString();
    db.prepare("INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at, sent_api_mid, sent_rfc_message_id, last_error_code) VALUES (?, 1, 'sent_unverified', ?, ?, 'legacy-mid', NULL, 'LEGACY_UNVERIFIED')").run(draftId, at, at);
    const dto = query.byDraftId(draftId);
    assert.equal(dto.source, "legacy_draft");
    assert.equal(dto.stage, null);
    assert.equal(dto.delivery_id, null);
    assert.equal(dto.request_id, null);
    assert.equal(dto.server_accepted, true);
    assert.equal(dto.safe_error_code, "LEGACY_UNVERIFIED");
  });

  test("a pre-send legacy draft reports server_accepted false", () => {
    const { db, query } = service();
    const draftId = newPublicId("dr");
    const at = new Date().toISOString();
    db.prepare("INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at) VALUES (?, 1, 'draft', ?, ?)").run(draftId, at, at);
    const dto = query.byDraftId(draftId);
    assert.equal(dto.source, "legacy_draft");
    assert.equal(dto.server_accepted, false);
  });

  test("a missing record is DELIVERY_NOT_FOUND, non-retryable, and says it proves nothing", () => {
    const { query } = service();
    for (const call of [
      () => query.byRequestId(newPublicId("req")),
      () => query.byDeliveryId(newPublicId("req")),
      () => query.byDraftId(newPublicId("dr")),
    ]) {
      assert.throws(call, (error) => {
        assert.equal(error.code, "DELIVERY_NOT_FOUND");
        assert.equal(error.retryable, false);
        assert.match(error.message, /does not prove the message was not sent/);
        return true;
      });
    }
  });

  test("a malformed id is refused before any lookup", () => {
    const { query } = service();
    assert.throws(() => query.byDeliveryId("req_short"), (e) => e.code === "DELIVERY_ID_INVALID");
    // a request id is not a valid draft id
    assert.throws(() => query.byDraftId(newPublicId("req")), (e) => e.code === "DELIVERY_ID_INVALID");
  });

test("projects reply-unavailable fallback metadata and live approval binding status", () => {
    const { db, query } = service();
    const row = seed(db, "not_sent");
    const fallbackRevId = newPublicId("dv");
    const fallbackHash = `sha256:${createHash("sha256").update(fallbackRevId).digest("hex")}`;
    const at = new Date().toISOString();
    db.prepare("UPDATE mail_delivery_attempts SET safe_error_code = 'DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE' WHERE delivery_id = ?").run(row.deliveryId);
    db.prepare("INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, created_by, created_at) VALUES (?, ?, 2, ?, ?, '[]', '[]', 'Re: subject', '<p>body</p>', 'new', 'agent:compose', ?)").run(fallbackRevId, row.draftId, fallbackHash, JSON.stringify(["a@example.test"]), at);
    db.prepare("UPDATE mail_drafts SET version = 2, current_revision_id = ?, status = 'draft', approved_revision_id = NULL, approved_content_hash = NULL, approval_confirmed_at = NULL WHERE draft_id = ?").run(fallbackRevId, row.draftId);
    db.prepare("INSERT INTO mail_draft_events (event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at) VALUES (?, ?, ?, 'revised', ?, ?, 'agent:compose', ?)").run(
      newPublicId("de"),
      row.draftId,
      fallbackRevId,
      fallbackHash,
      JSON.stringify({
        previous_revision_id: row.revisionId,
        revision_id: fallbackRevId,
        revision_no: 2,
        fallback_applied: true,
        fallback_reason: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
        previous_mode: "reply",
        next_mode: "new",
        approval_status: "reconfirmation_required",
        reply_target_clue: "targ…mid",
      }),
      at,
    );

    const initialDto = query.byDeliveryId(row.deliveryId);
    assert.deepEqual(initialDto.fallback, {
      applied: true,
      reason: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
      previous_mode: "reply",
      next_mode: "new",
      previous_revision_id: row.revisionId,
      revision_id: fallbackRevId,
      revision_no: 2,
      approval_status: "reconfirmation_required",
    });
    assert.equal(JSON.stringify(initialDto).includes("targ…mid"), false);

    // Move fallback revision to awaiting_confirmation, then approved, then sent
    db.prepare("UPDATE mail_drafts SET status = 'awaiting_confirmation', approved_revision_id = ?, approved_content_hash = ? WHERE draft_id = ?").run(fallbackRevId, fallbackHash, row.draftId);
    assert.equal(query.byDeliveryId(row.deliveryId).fallback.approval_status, "awaiting_confirmation");

    db.prepare("UPDATE mail_drafts SET approval_confirmed_at = ? WHERE draft_id = ?").run(at, row.draftId);
    assert.equal(query.byDeliveryId(row.deliveryId).fallback.approval_status, "approved");

    db.prepare("UPDATE mail_drafts SET status = 'sent' WHERE draft_id = ?").run(row.draftId);
    assert.equal(query.byDeliveryId(row.deliveryId).fallback.approval_status, "confirmed_and_sent");
  });
});
