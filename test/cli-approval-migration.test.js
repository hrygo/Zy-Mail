import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../src/db/migrations/runner.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { createMailApprovalGrantsService } from "../src/services/mail-approval-grants.js";
import { createMailDeliveryAttemptsService } from "../src/services/mail-delivery-attempts.js";
import { newPublicId } from "../src/workspace/ids.js";
import { addOperationLedger } from "./helpers/v2-ledger-fixtures.js";

process.env.ZYMAIL_POLICY_TEST = "1";
const NOW = "2026-10-03T08:00:00.000Z";

function fixture(t) {
  const db = createDatabase(":memory:");
  t.after(() => db.close());
  const definitions = migrationDefinitions();
  const old = definitions.slice(0, definitions.findIndex(d => d.id === "030-recall-approval") + 1);
  runMigrationsUnlocked(db, { definitions: old, now: NOW });
  // The draft and approval services answer their idempotency through the V2
  // operation ledger, which a V1 chain does not create. The migration bodies
  // are still the subject here, so the ledger is added without pretending the
  // rest of epoch 2 ran.
  addOperationLedger(db);
  const approvalService = createMailDraftApprovalService({ db, clock: () => new Date(NOW) });
  return {
    db, definitions,
    drafts: createMailDraftService({ db, clock: () => new Date(NOW) }),
    grants: createMailApprovalGrantsService({ db, approvalService, clock: () => new Date(NOW) }),
    attempts: createMailDeliveryAttemptsService({ db, clock: () => new Date(NOW) }),
  };
}

async function request(fx, status = "pending") {
  const draft = await fx.drafts.createDraft({
    request_id: newPublicId("req"), actor: "agent:cli",
    to: ["recipient@example.test"], subject: status, html_body: "<p>Review me.</p>",
  });
  const approval = fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id, actor: "agent:cli", request_id: newPublicId("req"), purpose: "mcp_send",
  });
  if (status !== "pending") fx.grants.approveFromLocalUi({
    request_id: approval.approval_request_id, draft_id: draft.draft_id,
    expected_revision_id: draft.revision_id, expected_content_hash: approval.content_hash,
    approved_by: "local_user",
  });
  if (status === "consumed") {
    const attempt = fx.attempts.beginAttempt({
      request_id: newPublicId("req"), draft_id: draft.draft_id, revision_id: draft.revision_id,
      approval_request_id: approval.approval_request_id, content_hash: approval.content_hash,
      actor: "agent:cli", owner_id: newPublicId("req"),
    });
    fx.grants.consumeForDelivery({
      request_id: approval.approval_request_id, draft_id: draft.draft_id,
      revision_id: draft.revision_id, content_hash: approval.content_hash, delivery_id: attempt.delivery_id,
    });
  }
  return { draft, approval };
}

test("CLI purpose migration preserves old approval/delivery rows, constraints and immutable 029", async t => {
  const fx = fixture(t);
  await request(fx);
  await request(fx, "approved");
  await request(fx, "consumed");
  const before = fx.db.prepare("SELECT * FROM mail_approval_requests ORDER BY request_id").all();
  const attempts = fx.db.prepare("SELECT * FROM mail_delivery_attempts").all();
  const checksum029 = fx.db.prepare("SELECT checksum FROM schema_migrations WHERE id = '029-mcp-approval-and-delivery'").get();
  const objects = fx.db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name IN ('mail_approval_requests','mail_delivery_attempts') AND sql IS NOT NULL ORDER BY name").all();
  runMigrationsUnlocked(fx.db, { definitions: fx.definitions, now: NOW });
  assert.deepEqual(fx.db.prepare("SELECT * FROM mail_approval_requests ORDER BY request_id").all(), before);
  assert.deepEqual(fx.db.prepare("SELECT * FROM mail_delivery_attempts").all(), attempts);
  assert.deepEqual(fx.db.prepare("SELECT checksum FROM schema_migrations WHERE id = '029-mcp-approval-and-delivery'").get(), checksum029);
  assert.deepEqual(fx.db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name IN ('mail_approval_requests','mail_delivery_attempts') AND sql IS NOT NULL ORDER BY name").all(), objects);
  assert.equal(fx.db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.deepEqual(fx.db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(fx.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  const extra = await request(fx);
  fx.db.prepare("UPDATE mail_approval_requests SET purpose = 'cli_send' WHERE request_id = ?").run(extra.approval.approval_request_id);
  assert.throws(() => fx.db.prepare("UPDATE mail_approval_requests SET purpose = 'anything' WHERE request_id = ?").run(extra.approval.approval_request_id));
  assert.throws(() => fx.db.prepare("DELETE FROM mail_approval_requests WHERE request_id = ?").run(attempts[0].approval_request_id));
  fx.db.prepare("UPDATE mail_delivery_attempts SET stage = 'unknown' WHERE delivery_id = ?").run(attempts[0].delivery_id);
  assert.throws(() => fx.db.prepare("UPDATE mail_delivery_attempts SET stage = 'prepared' WHERE delivery_id = ?").run(attempts[0].delivery_id), /DELIVERY_ATTEMPT_STAGE_TRANSITION_INVALID/);
  assert.equal(runMigrationsUnlocked(fx.db, { definitions: fx.definitions, now: NOW }).applied_ids.length, 0);
});

test("CLI preview creates only a UI request and replay cannot change its purpose", async t => {
  const fx = fixture(t);
  runMigrationsUnlocked(fx.db, { definitions: fx.definitions, now: NOW });
  const { draft } = await request(fx);
  const requestId = newPublicId("req");
  const pending = fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id, actor: "agent:cli", request_id: requestId, purpose: "cli_send",
  });
  assert.equal(pending.status, "pending");
  assert.equal(pending.purpose, "cli_send");
  assert.equal(pending.confirmation_channel, "webui");
  assert.equal(JSON.stringify(pending).includes("approval_token"), false);
  assert.throws(() => fx.grants.previewForApprovalRequest({
    draft_id: draft.draft_id, actor: "agent:cli", request_id: requestId, purpose: "mcp_send",
  }), e => e.code === "APPROVAL_REQUEST_CONFLICT");
});

test("a rebuild failure rolls back old rows, schema and migration registration", async t => {
  const fx = fixture(t);
  await request(fx, "consumed");
  const before = fx.db.prepare("SELECT * FROM mail_approval_requests").all();
  const attempts = fx.db.prepare("SELECT * FROM mail_delivery_attempts").all();
  const oldSql = fx.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'mail_approval_requests'").get().sql;
  const exec = fx.db.exec.bind(fx.db);
  fx.db.exec = sql => {
    if (/CREATE INDEX.*idx_mail_approval_requests_expiry/.test(String(sql))) {
      throw new Error("injected index restore failure");
    }
    return exec(sql);
  };
  assert.throws(() => runMigrationsUnlocked(fx.db, { definitions: fx.definitions, now: NOW }));
  fx.db.exec = exec;
  assert.deepEqual(fx.db.prepare("SELECT * FROM mail_approval_requests").all(), before);
  assert.deepEqual(fx.db.prepare("SELECT * FROM mail_delivery_attempts").all(), attempts);
  assert.equal(fx.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'mail_approval_requests'").get().sql, oldSql);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE id = '031-cli-ui-approval'").get().n, 0);
  assert.deepEqual(fx.db.prepare("PRAGMA foreign_key_check").all(), []);
  runMigrationsUnlocked(fx.db, { definitions: fx.definitions, now: NOW });
});
