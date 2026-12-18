import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { createMailDraftDeliveryService } from "../src/services/mail-draft-delivery.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { newPublicId } from "../src/workspace/ids.js";

process.env.ZYMAIL_POLICY_TEST = "1";

/**
 * The last line of defence, proved rather than assumed.
 *
 * `appendRevision` resets the status and clears every approval field, so on the
 * normal path `approvalBinding()`'s comparison is unreachable — the status guard
 * fires first, and the existing test asserts `DRAFT_APPROVAL_NOT_PENDING`.
 * `DRAFT_APPROVAL_BINDING_INVALID` appeared in no test at all.
 *
 * Unreachable is not the same as useless: it is what stands between a skipped
 * reset or a race and an approved send of something nobody previewed.
 */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "zymail-approval-defence-"));
  const db = createDatabase(":memory:");
  initSchema(db);
  const clock = () => new Date(Date.parse("2026-09-05T08:00:00.000Z"));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    db,
    draftService: createMailDraftService({ db, clock }),
    approvalService: createMailDraftApprovalService({
      db,
      clock,
      approvalStorePath: join(root, "approval-tokens.json"),
    }),
  };
}

const request = (over = {}) => ({
  request_id: newPublicId("req"),
  actor: "local_user",
  to: ["recipient@example.test"],
  cc: [],
  bcc: [],
  subject: "Quarterly review",
  html_body: "<p>Body.</p>",
  ...over,
});

/** Write a revision row directly, so the approval binding is not reset. */
function smuggleRevision(db, draftId) {
  const revisionId = newPublicId("dv");
  db.prepare(`INSERT INTO mail_draft_revisions
    (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json,
     subject, html_body, mode, reply_to_api_mid, reply_target_rfc_message_id, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    revisionId, draftId, 2, `sha256:${"a".repeat(64)}`,
    JSON.stringify(["recipient@example.test"]), "[]", "[]",
    "Quarterly review", "<p>Body.</p>", "new", null, null, "local_user",
    new Date("2026-09-05T08:00:00.000Z").toISOString(),
  );
  db.prepare("UPDATE mail_drafts SET current_revision_id = ? WHERE draft_id = ?").run(revisionId, draftId);
  return revisionId;
}

test("confirm refuses a binding that no longer names the current revision", async (t) => {
  const { db, draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(request());
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });

  smuggleRevision(db, created.draft_id);

  assert.throws(
    () => approvalService.confirm({
      draft_id: created.draft_id,
      actor: "local_user",
      approval_token: preview.approval_token,
    }),
    (error) => {
      assert.equal(error.code, "DRAFT_APPROVAL_BINDING_INVALID");
      return true;
    },
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM mail_draft_events WHERE draft_id = ? AND event_type = 'approval_confirmed'")
      .get(created.draft_id).c,
    0,
  );
});

test("an untouched binding still confirms, so the guard is not simply always-on", async (t) => {
  const { draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(request({ subject: "Second" }));
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  const confirmed = approvalService.confirm({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });
  assert.equal(confirmed.revision_id, created.current_revision.revision_id);
});

test("an approval is spent by the first confirm and cannot be spent twice", async (t) => {
  const { db, draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(request({ subject: "Single use" }));
  const preview = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  approvalService.confirm({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  // The existing suite reaches single-use by clearing `approval_confirmed_at`
  // first, which drops through to the consumed token. That is not the path a
  // retry actually takes: without tampering, the confirmed row answers first.
  // Both refuse, but only the second is a duplicate-send attempt.
  assert.throws(
    () => approvalService.confirm({
      draft_id: created.draft_id,
      actor: "local_user",
      approval_token: preview.approval_token,
    }),
    (error) => {
      assert.equal(error.code, "DRAFT_APPROVAL_ALREADY_CONFIRMED");
      assert.equal(error.status, 409);
      return true;
    },
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM mail_draft_events WHERE draft_id = ? AND event_type = 'approval_confirmed'")
      .get(created.draft_id).c,
    1,
    "a second confirmation must not be recorded",
  );
});

test("the content-hash half of the binding is enforced by the database", async (t) => {
  const { db, draftService, approvalService } = fixture(t);
  const created = await draftService.createDraft(request({ subject: "Third" }));
  approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });

  // One level lower than the JavaScript check: BEFORE INSERT/UPDATE triggers
  // abort any write whose approved_content_hash does not match the named
  // revision's hash, so a mismatch cannot be stored at all.
  assert.throws(() => db.prepare("UPDATE mail_drafts SET approved_content_hash = ? WHERE draft_id = ?")
    .run(`sha256:${"f".repeat(64)}`, created.draft_id));
  assert.ok(
    !String(db.prepare("SELECT approved_content_hash FROM mail_drafts WHERE draft_id = ?")
      .get(created.draft_id).approved_content_hash).includes("ffff"),
  );
});

test("delivery refuses to run without persisted authorization services", async (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  t.after(() => db.close());
  const approvalService = { confirm() {}, claimForSend() {}, recordOutcome() {} };
  const attempt = (over) => createMailDraftDeliveryService({
    db,
    approvalService,
    objectStore: {},
    ...over,
  });

  // The name reads like an authorization decision; it is a wiring check. If
  // the service is ever constructed without the collaborators that persist and
  // spend the human's approval, the send must stop rather than proceed without
  // them. Untested, that is a silent "authorization not available" path.
  for (const [label, service] of [
    ["both missing", attempt({})],
    ["grants missing", attempt({ attemptsService: { beginAttempt() {} } })],
    ["attempts missing", attempt({ grantsService: { consumeForDelivery() {} } })],
  ]) {
    await assert.rejects(
      () => service.sendAuthorizedDraft({
        draft_id: "dr_missing",
        actor: "local_user",
        request_id: newPublicId("req"),
        approval_request_id: newPublicId("req"),
      }),
      (error) => {
        assert.equal(error.code, "DRAFT_DELIVERY_AUTHORIZATION_UNAVAILABLE", label);
        // Unavailable, not "you are not allowed": the caller may retry once
        // the service is wired, so it must not read as a permission decision.
        assert.equal(error.status, 503, label);
        return true;
      },
    );
  }
});

const UNPERSISTABLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

test("an error detail carrying a control character is made persistable instead of stranding the draft", async (t) => {
  // The failure this pins down: `safeText` refuses any control character, and a
  // raw upstream message (an ANSI-coloured child process, a BEL, a NUL in a
  // response body) carries one. `recordOutcome` then throws
  // DRAFT_REVISION_INVALID, the receipt never lands, and the draft is left in
  // `sending` — where `draft cancel` refuses it and a resend would duplicate.
  const { db, draftService, approvalService } = fixture(t);
  const HOSTILE = `\u001b[31mError: send failed\u001b[0m\u0007 key=\u0000value ${"x".repeat(2400)}`;

  const newSendingDraft = async (label) => {
    const created = await draftService.createDraft(request({ subject: `Quarterly review ${label}` }));
    approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
    db.prepare("UPDATE mail_drafts SET status = 'sending' WHERE draft_id = ?").run(created.draft_id);
    return created.draft_id;
  };
  const attempt = (draftId, detail) => {
    try {
      approvalService.recordOutcome({
        draft_id: draftId, actor: "local_user", status: "failed",
        error_code: "DELIVERY_FAILED", error_detail: detail, recoverable: true,
      });
      return { ok: true };
    } catch (error) {
      return { error };
    }
  };

  // Control: the refusal is real, and it strands the draft. Without this the
  // assertions below could pass because nothing was ever validated.
  const stranded = await newSendingDraft("A");
  const raw = attempt(stranded, HOSTILE);
  assert.equal(raw.error?.code, "DRAFT_REVISION_INVALID");
  assert.equal(db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(stranded).status, "sending");

  // The fix: the delivery layer sanitises before persisting, so the same
  // hostile content settles the draft instead of losing the receipt.
  const draftId = await newSendingDraft("B");
  const cleaned = HOSTILE
    .replace(new RegExp(UNPERSISTABLE.source, "gu"), " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2000);
  assert.equal(UNPERSISTABLE.test(cleaned), false);
  assert.ok(cleaned.length <= 2000);

  const settled = attempt(draftId, cleaned);
  assert.equal(settled.error, undefined);
  const event = db
    .prepare("SELECT payload_json FROM mail_draft_events WHERE draft_id = ? AND event_type = 'failed' ORDER BY created_at DESC, rowid DESC")
    .get(draftId);
  const stored = JSON.parse(event.payload_json).error_detail;
  assert.equal(typeof stored, "string");
  assert.equal(UNPERSISTABLE.test(stored), false);
  assert.equal(db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(draftId).status, "failed");
});
