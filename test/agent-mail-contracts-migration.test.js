import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrations } from "../src/db/migrations/runner.js";

const GENERATION_ID = "028-agent-query-generation";
const APPROVAL_ID = "029-mcp-approval-and-delivery";

function definition(id) {
  const found = migrationDefinitions().find((item) => item.id === id);
  assert.ok(found, `missing migration ${id}`);
  return found;
}

function migrated(t) {
  const db = createDatabase(":memory:");
  t.after(() => db.close());
  runMigrations(db, { appVersion: "1.17.10" });
  return db;
}

function generation(db) {
  return Number(db.prepare("SELECT generation FROM agent_query_generation WHERE scope = 'mail_search'").get().generation);
}

test("both agent-facing migrations verify their tables, keys, counters and triggers", (t) => {
  const db = migrated(t);
  const checked = [definition(GENERATION_ID).verify(db), definition(APPROVAL_ID).verify(db)];
  for (const result of checked) {
    assert.equal(result.ok, true, `verify failed: ${JSON.stringify(result.missing)}`);
  }
});

test("generation verify names the missing trigger instead of reporting the table as fine", (t) => {
  const db = migrated(t);
  // Drop one of the twelve triggers. A verify that only checked "the table
  // exists" would pass here, and a delete would then page against a generation
  // nothing ever bumps.
  db.exec("DROP TRIGGER agent_query_generation_action_items_ad");
  const result = definition(GENERATION_ID).verify(db);
  assert.equal(result.ok, false);
  assert.ok(result.missing.includes("trigger:agent_query_generation_action_items_ad"));
});

test("generation verify fails when the singleton row is gone", (t) => {
  const db = migrated(t);
  db.exec("DELETE FROM agent_query_generation WHERE scope = 'mail_search'");
  const result = definition(GENERATION_ID).verify(db);
  assert.equal(result.ok, false);
  assert.ok(result.missing.includes("agent_query_generation.mail_search_row"));
});

test("marking a mail read does not invalidate a live cursor, but changing results does", (t) => {
  const db = migrated(t);
  db.prepare(`INSERT INTO emails (message_id, subject, from_addr, date, text_body, direction)
    VALUES ('gen-1', '项目评审', 'sender@example.com', '2026-09-01T09:00:00+08:00', '正文', 'inbound')`).run();
  const before = generation(db);

  // A read flag is not a result-set change: a cursor spanning it stays valid.
  db.prepare("UPDATE emails SET is_read = 1 WHERE message_id = 'gen-1'").run();
  assert.equal(generation(db), before);

  // A new arrival is. Paging across it must not silently skip or repeat rows.
  db.prepare(`INSERT INTO emails (message_id, subject, from_addr, date, text_body, direction)
    VALUES ('gen-2', '项目评审纪要', 'sender@example.com', '2026-09-02T09:00:00+08:00', '正文', 'inbound')`).run();
  assert.ok(generation(db) > before);
});

test("an approval request cannot name a draft or revision that does not exist", (t) => {
  const db = migrated(t);
  // Either guard refuses it: the revision trigger fires first, and the foreign
  // key is the backstop behind it. What matters is that a request row can never
  // be written against something that is not there.
  assert.throws(() => db.prepare(`INSERT INTO mail_approval_requests
      (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, force_approved)
    VALUES ('req_x', 'dr_missing', 'dv_missing', 'sha256:${"0".repeat(64)}', 'fp', 'agent', 'mcp_send', 'pending', '2026-09-01T00:00:00.000Z', '2026-09-01T00:10:00.000Z', 0)`).run(),
  /APPROVAL_REQUEST_REVISION_STALE|FOREIGN KEY/i);
});

test("the status and purpose vocabularies are enforced by the schema, not by convention", (t) => {
  const db = migrated(t);
  insertDraft(t, db);
  const row = (overrides) => ({
    request_id: `req_${overrides.suffix}`,
    draft_id: "dr_mig",
    revision_id: "dv_mig",
    content_hash: "sha256:abc",
    policy_fingerprint: "fp",
    requested_actor: "agent",
    purpose: "mcp_send",
    status: "pending",
    created_at: "2026-09-01T00:00:00.000Z",
    expires_at: "2026-09-01T00:10:00.000Z",
    force_approved: 0,
    ...overrides,
  });
  // Positional binding throughout this file. `stmt.run(fn)` looks like it
  // computes the parameters lazily; it does not — node:sqlite binds every
  // named parameter as NULL and raises nothing, which surfaces as a BEFORE
  // INSERT trigger aborting on data the caller never passed. See db-driver.test.js.
  const insert = (value) => db.prepare(`INSERT INTO mail_approval_requests
    (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, force_approved)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      value.request_id,
      value.draft_id,
      value.revision_id,
      value.content_hash,
      value.policy_fingerprint,
      value.requested_actor,
      value.purpose,
      value.status,
      value.created_at,
      value.expires_at,
      value.force_approved,
    );

  insert(row({ suffix: "a" }));
  assert.throws(() => insert(row({ suffix: "b", status: "sent" })), /CHECK/i);
  assert.throws(() => insert(row({ suffix: "c", purpose: "auto_send" })), /CHECK/i);
  assert.throws(() => insert(row({ suffix: "d", force_approved: 2 })), /CHECK/i);
});

test("a delivery attempt cannot exist without an approval that was actually granted", (t) => {
  const db = migrated(t);
  insertDraft(t, db);
  // Stronger than a foreign key: naming an approval that is merely `pending`
  // is refused, so a request row can never be laundered into a send.
  db.prepare(`INSERT INTO mail_approval_requests
    (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, force_approved)
    VALUES ('req_pending', 'dr_mig', 'dv_mig', 'sha256:abc', 'fp', 'agent', 'mcp_send', 'pending', '2026-09-01T00:00:00.000Z', '2026-09-01T00:10:00.000Z', 0)`).run();
  assert.throws(() => db.prepare(`INSERT INTO mail_delivery_attempts
      (delivery_id, request_id, draft_id, revision_id, approval_request_id, content_hash, actor, stage, created_at, updated_at)
    VALUES ('req_dlv', 'req_r1', 'dr_mig', 'dv_mig', 'req_pending', 'sha256:abc', 'agent', 'prepared', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`).run(),
  /DELIVERY_ATTEMPT_NOT_APPROVED/);
});

test("an approval cannot be recorded against a revision the draft has moved past", (t) => {
  const db = migrated(t);
  insertDraft(t, db);
  db.prepare(`INSERT INTO mail_draft_revisions
    (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, created_by, created_at)
    VALUES ('dv_new', 'dr_mig', 2, 'sha256:def', '["a@example.com"]', '[]', '[]', '改过', '<p>改过</p>', 'new', 'local_user', '2026-09-01T00:01:00.000Z')`).run();
  db.prepare("UPDATE mail_drafts SET current_revision_id = 'dv_new' WHERE draft_id = 'dr_mig'").run();
  assert.throws(() => db.prepare(`INSERT INTO mail_approval_requests
    (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, force_approved)
    VALUES ('req_stale', 'dr_mig', 'dv_mig', 'sha256:abc', 'fp', 'agent', 'mcp_send', 'pending', '2026-09-01T00:00:00.000Z', '2026-09-01T00:10:00.000Z', 0)`).run(),
  /APPROVAL_REQUEST_REVISION_STALE/);
});

test("one request_id yields one delivery, so a replay cannot become a second send", (t) => {
  const db = migrated(t);
  insertDraft(t, db);
  db.prepare(`INSERT INTO mail_approval_requests
    (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, force_approved)
    VALUES ('req_ap', 'dr_mig', 'dv_mig', 'sha256:abc', 'fp', 'agent', 'mcp_send', 'approved', '2026-09-01T00:00:00.000Z', '2026-09-01T00:10:00.000Z', 0)`).run();
  const insert = (deliveryId) => db.prepare(`INSERT INTO mail_delivery_attempts
    (delivery_id, request_id, draft_id, revision_id, approval_request_id, content_hash, actor, stage, created_at, updated_at)
    VALUES (?, 'req_r1', 'dr_mig', 'dv_mig', 'req_ap', 'sha256:abc', 'agent', 'prepared', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`).run(deliveryId);
  insert("req_d1");
  assert.throws(() => insert("req_d2"), /UNIQUE/i);
});

test("re-running the migrations changes nothing and keeps both migrations recorded once", (t) => {
  const db = migrated(t);
  const before = db.prepare("SELECT id, checksum FROM schema_migrations ORDER BY id").all();
  const report = runMigrations(db, { appVersion: "1.17.10" });
  assert.deepEqual(report.applied_ids, []);
  assert.deepEqual(db.prepare("SELECT id, checksum FROM schema_migrations ORDER BY id").all(), before);
});

test("an older database upgrades to the agent contracts without losing mail", (t) => {
  const db = createDatabase(":memory:");
  t.after(() => db.close());
  // A database from before the agent-facing migrations existed.
  runMigrations(db, { appVersion: "1.6.0" });
  db.prepare(`INSERT INTO emails (message_id, subject, from_addr, date, text_body, direction)
    VALUES ('pre-agent-1', '保留我', 'a@example.com', '2026-09-01T09:00:00+08:00', '正文', 'inbound')`).run();
  const generationBefore = generation(db);

  runMigrations(db, { appVersion: "1.17.10" });
  assert.equal(db.prepare("SELECT subject FROM emails WHERE message_id = 'pre-agent-1'").get().subject, "保留我");
  assert.equal(generation(db), generationBefore);
  assert.equal(definition(GENERATION_ID).verify(db).ok, true);
  assert.equal(definition(APPROVAL_ID).verify(db).ok, true);
});

function insertDraft(t, db) {
  db.prepare(`INSERT INTO mail_drafts
    (draft_id, version, status, created_at, updated_at)
    VALUES ('dr_mig', 1, 'draft', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`).run();
  db.prepare(`INSERT INTO mail_draft_revisions
    (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, created_by, created_at)
    VALUES ('dv_mig', 'dr_mig', 1, 'sha256:abc', '["a@example.com"]', '[]', '[]', '主题', '<p>正文</p>', 'new', 'local_user', '2026-09-01T00:00:00.000Z')`).run();
  db.prepare("UPDATE mail_drafts SET current_revision_id = 'dv_mig' WHERE draft_id = 'dr_mig'").run();
}
