import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const CLI = join(process.cwd(), "bin", "zy-mail.js");

const SEED = `
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createDatabase } from "./src/db/driver.js";
import { initSchema } from "./src/db/index.js";
import { newPublicId } from "./src/workspace/ids.js";

const home = process.env.ZYMAIL_HOME;
const db = createDatabase(join(home, "data", "mail.db"));
initSchema(db);
const at = new Date().toISOString();
const insert = (stage, mid, draftStatus = "sending") => {
  const draftId = newPublicId("dr");
  const revisionId = newPublicId("dv");
  const approvalId = newPublicId("req");
  const requestId = newPublicId("req");
  const deliveryId = newPublicId("req");
  const rfcId = mid ? "<" + mid + "@example.test>" : null;
  const hash = "sha256:" + createHash("sha256").update(draftId).digest("hex");
  db.prepare("INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at) VALUES (?, 1, ?, ?, ?)").run(draftId, draftStatus, at, at);
  db.prepare("INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, created_by, created_at) VALUES (?, ?, 1, ?, ?, '[]', '[]', 'subject', '<p>body</p>', 'new', 'agent:compose', ?)").run(revisionId, draftId, hash, JSON.stringify(["a@example.test"]), at);
  const settled = draftStatus === "sent";
  db.prepare("UPDATE mail_drafts SET current_revision_id = ?, sent_api_mid = ?, sent_rfc_message_id = ? WHERE draft_id = ?").run(revisionId, settled ? mid : null, settled ? rfcId : null, draftId);
  db.prepare("INSERT INTO mail_approval_requests (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, approved_at, approved_by) VALUES (?, ?, ?, ?, 'test', 'agent:compose', 'mcp_send', 'approved', ?, ?, ?, 'local_user')").run(approvalId, draftId, revisionId, hash, at, at, at);
  db.prepare("INSERT INTO mail_delivery_attempts (delivery_id, request_id, draft_id, revision_id, approval_request_id, content_hash, actor, stage, created_at, updated_at, server_api_mid, server_rfc_message_id) VALUES (?, ?, ?, ?, ?, ?, 'agent:compose', ?, ?, ?, ?, ?)").run(deliveryId, requestId, draftId, revisionId, approvalId, hash, stage, at, at, mid, rfcId);
  db.prepare("UPDATE mail_approval_requests SET status = 'consumed', consumed_delivery_id = ? WHERE request_id = ?").run(deliveryId, approvalId);
  if (settled) db.prepare("INSERT INTO emails (message_id, api_mid, subject, direction) VALUES (?, ?, 'subject', 'outbound')").run(rfcId, mid);
  return { deliveryId, draftId, requestId, rfcId };
};

const verified = insert("verified", "api-mid-verified", "sent").deliveryId;
const staleVerified = insert("verified", "api-mid-stale");
const unknown = insert("unknown", null).deliveryId;
const unknownWithMid = insert("unknown", "api-mid-unknown");
const retryKey = unknownWithMid.requestId;
function lease(attempt, time) {
  db.prepare("UPDATE mail_delivery_attempts SET owner_id = ?, lease_expires_at = ? WHERE delivery_id = ?")
    .run(newPublicId("req"), new Date(time).toISOString(), attempt.deliveryId);
  return attempt;
}
const prepared = lease(insert("prepared", null), Date.now() - 60_000);
const active = lease(insert("prepared", null), Date.now() + 600_000);
const invalidPrepared = insert("prepared", null);
const remoteStarted = lease(insert("remote_started", null), Date.now() - 60_000);
db.close();
process.stdout.write(JSON.stringify({
  verified, staleVerified, unknown, unknownWithMid: unknownWithMid.deliveryId, retryKey, prepared, active, invalidPrepared, remoteStarted,
}));
`;

function seed() {
  const home = mkdtempSync(join(tmpdir(), "zymail-delivery-cli-"));
  mkdirSync(join(home, "data"), { recursive: true });
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", SEED], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return { home, ids: JSON.parse(result.stdout), cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function run(home, args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home, ZYMAIL_HOME: home, npm_config_cache: join(home, "npm-cache"), NO_COLOR: "1", ...extraEnv },
    encoding: "utf8",
  });
  let envelope = null;
  try {
    envelope = JSON.parse(result.stdout);
  } catch {
    envelope = null;
  }
  return { status: result.status, envelope, stderr: result.stderr };
}

function fakeSession(home) {
  const marker = join(home, "session-calls");
  const apiSessionUrl = pathToFileURL(join(process.cwd(), "src", "auth", "api-session.js")).href;
  const preload = `
    import { appendFileSync } from "node:fs";
    import { ApiSession } from ${JSON.stringify(apiSessionUrl)};
    ApiSession.prototype.loadPersisted = function () { appendFileSync(process.env.ZY_TEST_SESSION_MARKER, "load\\n"); return true; };
    ApiSession.prototype.readMessage = async function (mid) {
      appendFileSync(process.env.ZY_TEST_SESSION_MARKER, "read\\n");
      return { mid, messageId: "<" + mid + "@example.test>", subject: "subject", htmlBody: "<p>body</p>" };
    };
    ApiSession.prototype.sendMail = async function () { throw new Error("unexpected send"); };
  `;
  return { marker, env: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`, ZY_TEST_SESSION_MARKER: marker } };
}

test("a plain delivery read declares no remote access and no reconcile field", () => {
  const fixture = seed();
  try {
    const { envelope } = run(fixture.home, ["query", "delivery", fixture.ids.verified]);
    assert.equal(envelope.status, "ready");
    assert.equal(envelope.code, "DELIVERY_READY");
    assert.equal(envelope.data.stage, "verified");
    assert.equal(envelope.data.server_accepted, true);
    assert.equal(Object.hasOwn(envelope.data, "reconcile"), false);
    assert.equal(envelope.side_effects.local_read, true);
    assert.equal(envelope.side_effects.remote_read, false);
  } finally {
    fixture.cleanup();
  }
});

test("--reconcile on a settled stage reports why it did nothing and declares no server read", () => {
  const fixture = seed();
  try {
    const { envelope } = run(fixture.home, ["query", "delivery", fixture.ids.verified, "--reconcile"]);
    assert.equal(envelope.status, "ready");
    assert.equal(envelope.code, "DELIVERY_READY");
    assert.equal(envelope.data.reconcile.reconciled, false);
    assert.equal(envelope.data.reconcile.reason, "stage_verified_needs_no_reconciliation");
    assert.equal(envelope.data.stage, "verified");
    // Nothing was read from the server and nothing was written: a declaration
    // that says otherwise is the over-reporting this command must not do.
    assert.equal(envelope.side_effects.local_read, true);
    assert.equal(envelope.side_effects.remote_read, false);
    assert.equal(envelope.side_effects.local_write, false);
  } finally {
    fixture.cleanup();
  }
});

test("query delivery reconciles an expired prepared attempt locally and leaves active and remote-started attempts alone", () => {
  const fixture = seed();
  try {
    const { prepared, active, invalidPrepared, remoteStarted } = fixture.ids;
    const fake = fakeSession(fixture.home);
    const lookup = (...args) => run(fixture.home, ["query", "delivery", ...args], fake.env);
    const original = lookup(prepared.deliveryId).envelope;
    assert.equal(original.data.stage, "prepared");
    assert.equal(original.side_effects.local_write, false);
    assert.equal(original.next_action.code, "DELIVERY_PREPARED_CHECK");
    assert.match(original.next_action.command, /--reconcile/);

    const recovered = lookup("--request-id", prepared.requestId, "--reconcile");
    assert.equal(recovered.status, 0);
    assert.equal(recovered.envelope.code, "DELIVERY_RECONCILED");
    assert.equal(recovered.envelope.data.stage, "not_sent");
    assert.equal(recovered.envelope.data.draft_status, "failed");
    assert.equal(recovered.envelope.data.server_accepted, false);
    assert.equal(recovered.envelope.data.reconcile.reason, "prepared_attempt_recovered");
    assert.equal(recovered.envelope.next_action.code, "HUMAN_DECISION_REQUIRED");
    assert.equal(recovered.envelope.side_effects.local_write, true);
    assert.equal(recovered.envelope.side_effects.remote_read, false);
    assert.equal(recovered.envelope.side_effects.remote_write, false);

    for (const [attempt, stage, reason] of [
      [prepared, "not_sent", "stage_not_sent_needs_no_reconciliation"],
      [active, "prepared", "prepared_lease_active"],
      [invalidPrepared, "prepared", "prepared_binding_unavailable"],
      [remoteStarted, "remote_started", "no_server_identifier_recorded"],
    ]) {
      const check = lookup(attempt.deliveryId, "--reconcile").envelope;
      assert.equal(check.data.stage, stage);
      assert.equal(check.data.reconcile.reason, reason);
      assert.equal(check.side_effects.local_write, false);
      assert.equal(check.side_effects.remote_read, false);
    }
    assert.equal(existsSync(fake.marker), false);
  } finally {
    fixture.cleanup();
  }
});

test("an unknown stage names the resend risk in next_action", () => {
  const fixture = seed();
  try {
    const { envelope } = run(fixture.home, ["query", "delivery", fixture.ids.unknown]);
    assert.equal(envelope.status, "ready");
    assert.equal(envelope.data.stage, "unknown");
    assert.equal(envelope.data.server_accepted, null);
    assert.deepEqual(envelope.next_action, {
      code: "DELIVERY_UNKNOWN_DO_NOT_RESEND", delivery_id: fixture.ids.unknown,
      command: `zy-mail query delivery ${fixture.ids.unknown} --agent-json`,
    });
  } finally {
    fixture.cleanup();
  }
});

test("--reconcile without a selector fails before any database work", () => {
  const fixture = seed();
  try {
    const { status, envelope } = run(fixture.home, ["query", "delivery", "--reconcile"]);
    assert.equal(status, 1);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.side_effects.local_read, false);
  } finally {
    fixture.cleanup();
  }
});

test("reconcile persists a matching server read and reports its actual effects", () => {
  const fixture = seed();
  try {
    const fake = fakeSession(fixture.home);
    const result = run(fixture.home, ["query", "delivery", "--request-id", fixture.ids.retryKey, "--reconcile"], fake.env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.envelope.status, "ready");
    assert.equal(result.envelope.data.reconcile.reconciled, true);
    assert.equal(result.envelope.data.stage, "verified");
    assert.equal(result.envelope.data.delivery_id, fixture.ids.unknownWithMid);
    assert.equal(result.envelope.data.request_id, fixture.ids.retryKey);
    assert.equal(result.envelope.side_effects.remote_read, true);
    assert.equal(result.envelope.side_effects.local_write, true);
    assert.equal(result.envelope.side_effects.remote_write, false);
    assert.deepEqual(readFileSync(fake.marker, "utf8").trim().split("\n"), ["load", "read"]);
    const reread = run(fixture.home, ["query", "delivery", fixture.ids.unknownWithMid]);
    assert.equal(reread.envelope.data.stage, "verified");
    assert.equal(reread.envelope.data.draft_status, "sent");
    const sent = run(fixture.home, ["query", "search", "--direction", "outbound"]);
    assert.equal(sent.envelope.data.results.filter((email) => email.api_mid === "api-mid-unknown").length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("reconcile without a server identifier never initializes a session", () => {
  const fixture = seed();
  try {
    const fake = fakeSession(fixture.home);
    const result = run(fixture.home, ["query", "delivery", fixture.ids.unknown, "--reconcile"], fake.env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.envelope.data.reconcile.reason, "no_server_identifier_recorded");
    assert.equal(result.envelope.side_effects.remote_read, false);
    assert.equal(existsSync(fake.marker), false);
  } finally {
    fixture.cleanup();
  }
});

test("a blocked reconciliation still reports the completed remote read", () => {
  const fixture = seed();
  try {
    const fake = fakeSession(fixture.home);
    mkdirSync(join(fixture.home, "data", "upgrade"), { recursive: true });
    writeFileSync(join(fixture.home, "data", "upgrade", "maintenance.json"), "{}");
    const result = run(fixture.home, ["query", "delivery", fixture.ids.unknownWithMid, "--reconcile"], fake.env);
    assert.equal(result.status, 1);
    assert.equal(result.envelope.status, "failed");
    assert.equal(result.envelope.side_effects.remote_read, true);
    assert.equal(result.envelope.side_effects.remote_write, false);
    assert.deepEqual(readFileSync(fake.marker, "utf8").trim().split("\n"), ["load", "read"]);
  } finally {
    fixture.cleanup();
  }
});

test("delivery schema exposes the reconcile flag", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-delivery-schema-"));
  try {
    const result = run(home, ["schema", "query", "delivery"]);
    assert.equal(result.status, 0);
    assert.equal(result.envelope.data.input_schema.properties.reconcile.type, "boolean");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a historical verified attempt repairs an unfinished draft and sent projection once", (t) => {
  const fixture = seed();
  t.after(fixture.cleanup);
  const fake = fakeSession(fixture.home);
  const original = fixture.ids.staleVerified;
  const args = ["query", "delivery", "--request-id", original.requestId, "--reconcile"];
  const initial = run(fixture.home, args, fake.env).envelope;
  assert.equal(initial.status, "ready");
  assert.equal(initial.data.reconcile.reconciled, true);
  assert.equal(initial.data.draft_status, "sent");
  assert.equal(initial.side_effects.local_write, true);

  const repeat = run(fixture.home, args, fake.env).envelope;
  assert.equal(repeat.data.reconcile.reconciled, false);
  assert.equal(repeat.side_effects.local_write, false);
  assert.equal(repeat.side_effects.remote_read, false);
  assert.deepEqual(readFileSync(fake.marker, "utf8").trim().split("\n"), ["load", "read"]);
});
