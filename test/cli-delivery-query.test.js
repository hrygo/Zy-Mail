/**
 * `zy-mail query delivery` — the shared delivery read from the CLI side.
 *
 * The properties that matter here are the boundary ones: the three selectors
 * must agree, an `--agent-json` read must be `ready / DELIVERY_READY` (a
 * completed read, not a successful send), argument errors must be raised
 * before the database is opened, and the read must never write.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { newPublicId } from "../src/workspace/ids.js";
import { createHash } from "node:crypto";

let home;
let dbPath;
let row;

function seed(requestId = newPublicId("req")) {
  const db = createDatabase(dbPath);
  initSchema(db);
  const draftId = newPublicId("dr");
  const revisionId = newPublicId("dv");
  const approvalId = newPublicId("req");
  const deliveryId = newPublicId("req");
  const hash = `sha256:${createHash("sha256").update(draftId).digest("hex")}`;
  const at = new Date().toISOString();
  db.prepare("INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at) VALUES (?, 1, 'sent', ?, ?)").run(draftId, at, at);
  db.prepare("INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, created_by, created_at) VALUES (?, ?, 1, ?, ?, '[]', '[]', 'subject', '<p>body</p>', 'new', 'agent:compose', ?)").run(revisionId, draftId, hash, JSON.stringify(["a@example.test"]), at);
  db.prepare("UPDATE mail_drafts SET current_revision_id = ?, approved_revision_id = ?, approved_content_hash = ? WHERE draft_id = ?").run(revisionId, revisionId, hash, draftId);
  db.prepare("INSERT INTO mail_approval_requests (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, approved_at, approved_by) VALUES (?, ?, ?, ?, 'test', 'agent:compose', 'mcp_send', 'approved', ?, ?, ?, 'local_user')").run(approvalId, draftId, revisionId, hash, at, at, at);
  db.prepare("INSERT INTO mail_delivery_attempts (delivery_id, request_id, draft_id, revision_id, approval_request_id, content_hash, actor, stage, created_at, updated_at, server_api_mid, server_rfc_message_id) VALUES (?, ?, ?, ?, ?, ?, 'agent:compose', 'verified', ?, ?, 'api-mid', '<rfc@example.test>')").run(deliveryId, requestId, draftId, revisionId, approvalId, hash, at, at);
  db.close();
  return { draftId, requestId, deliveryId };
}

function run(args, env = {}) {
  try {
    const stdout = execFileSync(process.execPath, [resolve("scripts/pipeline/query-emails.js"), ...args], {
      cwd: resolve("."),
      env: { ...process.env, ZYMAIL_HOME: home, ...env },
      encoding: "utf8",
    });
    return { code: 0, stdout };
  } catch (error) {
    return { code: error.status, stdout: error.stdout || "" };
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "zymail-cli-delivery-"));
  mkdirSync(join(home, "data"), { recursive: true });
  dbPath = join(home, "data", "mail.db");
  row = seed();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("query delivery", () => {
  it("resolves all three selectors to the same object", () => {
    const a = JSON.parse(run(["delivery", row.deliveryId]).stdout);
    const b = JSON.parse(run(["delivery", "--request-id", row.requestId]).stdout);
    const c = JSON.parse(run(["delivery", "--draft-id", row.draftId]).stdout);
    assert.deepEqual(a, b);
    assert.deepEqual(a, c);
    assert.equal(a.source, "attempt");
    assert.equal(a.stage, "verified");
    assert.equal(a.server_accepted, true);
  });

  it("--agent-json is ready / DELIVERY_READY and never claims a remote write", () => {
    const env = JSON.parse(run(["delivery", row.deliveryId, "--agent-json"]).stdout);
    assert.equal(env.schema_version, 1);
    assert.equal(env.product, "zy-mail");
    assert.equal(env.status, "ready");
    assert.equal(env.code, "DELIVERY_READY");
    assert.equal(env.data.stage, "verified");
    assert.equal(env.retryable, false);
    assert.equal(env.side_effects.local_read, true);
    assert.equal(env.side_effects.local_write, false);
    assert.equal(env.side_effects.remote_write, false);
  });

  it("recovers the exact attempt by ordinary and maximum-length caller request keys", () => {
    for (const key of ["req_a-B_0123", "req_176fe2e7-4078-46da-8714-745c19a82707", `req_${"A".repeat(128)}`]) {
      const attempt = seed(key);
      const match = run(["delivery", "--request-id", key, "--agent-json"]);
      assert.equal(match.code, 0, match.stdout);
      const { data } = JSON.parse(match.stdout);
      assert.equal(data.request_id, key);
      assert.equal(data.delivery_id, attempt.deliveryId);
      assert.equal(data.server_accepted, true);
      assert.equal(run(["delivery", key]).code, 1, "caller keys do not become positional delivery IDs");
    }
  });

  it("rejects zero selectors, two selectors and a malformed id", () => {
    assert.match(JSON.parse(run(["delivery"]).stdout).message, /exactly one delivery selector/);
    assert.match(JSON.parse(run(["delivery", row.deliveryId, "--draft-id", row.draftId]).stdout).message, /mutually exclusive/);
    assert.match(JSON.parse(run(["delivery", "req_nope"]).stdout).message, /must be a req_ public id/);
  });

  it("a request id passed positionally is not silently resolved against the delivery table", () => {
    const { code, stdout } = run(["delivery", row.requestId]);
    assert.equal(code, 1);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.error, "DELIVERY_NOT_FOUND");
    assert.match(parsed.message, /does not prove the message was not sent/);
  });

  it("rejects an unknown flag", () => {
    assert.match(JSON.parse(run(["delivery", row.deliveryId, "--nope", "x"]).stdout).message, /unknown option/);
  });

  it("never writes to the database", () => {
    const before = statSync(dbPath).mtimeMs;
    run(["delivery", row.deliveryId, "--agent-json"]);
    run(["delivery", "--request-id", row.requestId, "--agent-json"]);
    run(["delivery", "--draft-id", row.draftId, "--agent-json"]);
    assert.equal(statSync(dbPath).mtimeMs, before, "mail.db mtime changed");
    const conn = createDatabase(dbPath, { readonly: true });
    const migrations = conn.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get().n;
    conn.close();
    assert.ok(migrations > 0, "schema unexpectedly missing");
  });

it("surfaces PREVIEW_DRAFT next_action and fallback details when reply target was unavailable", () => {
    const db = createDatabase(dbPath);
    const draftId = newPublicId("dr");
    const rev1 = newPublicId("dv");
    const rev2 = newPublicId("dv");
    const approvalId = newPublicId("req");
    const requestId = newPublicId("req");
    const deliveryId = newPublicId("req");
    const hash1 = `sha256:${createHash("sha256").update(rev1).digest("hex")}`;
    const hash2 = `sha256:${createHash("sha256").update(rev2).digest("hex")}`;
    const at = new Date().toISOString();
    db.prepare("INSERT INTO mail_drafts (draft_id, version, status, last_error_code, created_at, updated_at) VALUES (?, 2, 'draft', 'DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE', ?, ?)").run(draftId, at, at);
    db.prepare("INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, reply_to_api_mid, created_by, created_at) VALUES (?, ?, 1, ?, ?, '[]', '[]', 'Original', '<p>body</p>', 'reply', 'target-mid', 'agent:compose', ?)").run(rev1, draftId, hash1, JSON.stringify(["a@example.test"]), at);
    db.prepare("INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, created_by, created_at) VALUES (?, ?, 2, ?, ?, '[]', '[]', 'Re: Original', '<p>body</p>', 'new', 'agent:compose', ?)").run(rev2, draftId, hash2, JSON.stringify(["a@example.test"]), at);
    db.prepare("UPDATE mail_drafts SET current_revision_id = ? WHERE draft_id = ?").run(rev1, draftId);
    db.prepare("INSERT INTO mail_approval_requests (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, approved_at, approved_by) VALUES (?, ?, ?, ?, 'test', 'agent:compose', 'cli_send', 'approved', ?, ?, ?, 'local_user')").run(approvalId, draftId, rev1, hash1, at, at, at);
    db.prepare("INSERT INTO mail_delivery_attempts (delivery_id, request_id, draft_id, revision_id, approval_request_id, content_hash, actor, stage, created_at, updated_at, safe_error_code) VALUES (?, ?, ?, ?, ?, ?, 'agent:compose', 'not_sent', ?, ?, 'DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE')").run(deliveryId, requestId, draftId, rev1, approvalId, hash1, at, at);
    db.prepare("UPDATE mail_approval_requests SET status = 'consumed', consumed_delivery_id = ? WHERE request_id = ?").run(deliveryId, approvalId);
    db.prepare("UPDATE mail_drafts SET current_revision_id = ? WHERE draft_id = ?").run(rev2, draftId);
    db.prepare("INSERT INTO mail_draft_events (event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at) VALUES (?, ?, ?, 'revised', ?, ?, 'agent:compose', ?)").run(
      newPublicId("de"),
      draftId,
      rev2,
      hash2,
      JSON.stringify({
        previous_revision_id: rev1,
        revision_id: rev2,
        revision_no: 2,
        fallback_applied: true,
        fallback_reason: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
        previous_mode: "reply",
        next_mode: "new",
        approval_status: "reconfirmation_required",
      }),
      at,
    );
    db.close();

    const res = JSON.parse(run(["delivery", deliveryId, "--agent-json"]).stdout);
    assert.equal(res.status, "ready");
    assert.equal(res.code, "DELIVERY_READY");
    assert.equal(res.data.stage, "not_sent");
    assert.equal(res.data.server_accepted, false);
    assert.equal(res.data.fallback.applied, true);
    assert.equal(res.data.fallback.previous_mode, "reply");
    assert.equal(res.data.fallback.next_mode, "new");
    assert.equal(res.data.fallback.revision_id, rev2);
    assert.equal(res.next_action.code, "PREVIEW_DRAFT");
    assert.equal(res.next_action.draft_id, draftId);
    assert.equal(res.next_action.fallback_revision_id, rev2);
  });
});
