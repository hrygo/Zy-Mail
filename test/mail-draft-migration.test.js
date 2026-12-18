import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../src/db/migrations/runner.js";

const DRAFT_MIGRATION_ID = "016-mail-drafts";
const NOW = "2026-09-05T00:00:00.000Z";
const HASH = (letter) => `sha256:${letter.repeat(64)}`;

function definitionsThrough(id) {
  const definitions = migrationDefinitions();
  const index = definitions.findIndex((definition) => definition.id === id);
  assert.notEqual(index, -1, `missing ${id} migration`);
  return definitions.slice(0, index + 1);
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
}

function objectCount(db, type, name) {
  return Number(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = ? AND name = ?").get(type, name).count || 0);
}

function seedDraft(db, { draftId = "dr_test", revisionId = "dv_test", revisionNo = 1 } = {}) {
  db.prepare(`INSERT INTO mail_drafts
    (draft_id, version, status, created_at, updated_at)
    VALUES (?, 1, 'draft', ?, ?)`).run(draftId, NOW, NOW);
  db.prepare(`INSERT INTO mail_draft_revisions
    (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json,
     subject, html_body, mode, created_by, created_at)
    VALUES (?, ?, ?, ?, '[]', '[]', '[]', 'Test subject', '<p>Test body</p>', 'new', 'test', ?)`).run(
    revisionId,
    draftId,
    revisionNo,
    HASH("r"),
    NOW,
  );
  db.prepare("UPDATE mail_drafts SET current_revision_id = ? WHERE draft_id = ?").run(revisionId, draftId);
}

function seedResource(db, { resourceId, storageClass = "managed_object", hash = HASH("a") }) {
  db.prepare(`INSERT INTO workspace_resources
    (resource_id, version, kind, storage_class, object_hash, object_key, media_type, size,
     sensitivity, availability, lifecycle_state, created_at, updated_at)
    VALUES (?, 1, 'attachment', ?, ?, NULL, 'application/octet-stream', 3,
      'normal', 'available', 'active', ?, ?)`).run(resourceId, storageClass, hash, NOW, NOW);
}

test("016 creates the versioned draft, revision, attachment, and audit tables", () => {
  const db = createDatabase(":memory:");
  const report = runMigrationsUnlocked(db, { appVersion: "2.2.0", definitions: definitionsThrough(DRAFT_MIGRATION_ID), now: NOW });

  assert.deepEqual(report.applied_ids.at(-1), DRAFT_MIGRATION_ID);
  assert.deepEqual(tableColumns(db, "mail_drafts"), [
    "draft_id", "version", "current_revision_id", "status", "approved_revision_id",
    "approved_content_hash", "approval_expires_at", "approval_confirmed_at",
    "sent_api_mid", "sent_rfc_message_id", "last_error_code", "last_error_at",
    "created_at", "updated_at",
  ]);
  assert.deepEqual(tableColumns(db, "mail_draft_revisions"), [
    "revision_id", "draft_id", "revision_no", "content_hash", "to_json", "cc_json",
    "bcc_json", "subject", "html_body", "mode", "reply_to_api_mid",
    "reply_target_rfc_message_id", "created_by", "created_at",
  ]);
  assert.deepEqual(tableColumns(db, "mail_draft_revision_attachments"), [
    "revision_id", "attachment_order", "resource_id", "filename", "media_type",
    "size", "content_hash",
  ]);
  assert.deepEqual(tableColumns(db, "mail_draft_events"), [
    "event_id", "draft_id", "revision_id", "event_type", "payload_hash",
    "payload_json", "actor", "created_at",
  ]);

  for (const table of [
    "mail_drafts",
    "mail_draft_revisions",
    "mail_draft_revision_attachments",
    "mail_draft_events",
  ]) assert.equal(objectCount(db, "table", table), 1, `missing ${table}`);
  for (const index of [
    "idx_mail_drafts_status_updated",
    "idx_mail_drafts_current_revision",
    "idx_mail_draft_revisions_draft_revision",
    "idx_mail_draft_revision_attachments_resource",
    "idx_mail_draft_events_draft_created",
    "idx_mail_draft_events_revision_created",
  ]) assert.equal(objectCount(db, "index", index), 1, `missing ${index}`);
  for (const trigger of [
    "mail_draft_revisions_immutable_update",
    "mail_draft_revisions_immutable_delete",
    "mail_draft_revision_attachments_immutable_update",
    "mail_draft_revision_attachments_immutable_delete",
    "mail_draft_revision_attachments_managed_resource_insert",
    "mail_draft_events_immutable_update",
    "mail_draft_events_immutable_delete",
    "mail_drafts_revision_refs_insert",
    "mail_drafts_revision_refs_update",
  ]) assert.equal(objectCount(db, "trigger", trigger), 1, `missing ${trigger}`);

  for (const forbidden of ["local_path", "absolute_path", "temporary_path", "staging_path"]) {
    assert.equal(tableColumns(db, "mail_draft_revision_attachments").includes(forbidden), false);
  }
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  db.close();
});

test("016 enforces draft modes, managed attachment snapshots, and append-only events", () => {
  const db = createDatabase(":memory:");
  runMigrationsUnlocked(db, { appVersion: "2.2.0", now: NOW });
  seedDraft(db);

  assert.throws(
    () => db.prepare(`INSERT INTO mail_draft_revisions
      (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json,
       subject, html_body, mode, reply_to_api_mid, created_by, created_at)
      VALUES ('dv_bad_new', 'dr_test', 2, ?, '[]', '[]', '[]', 'bad', '<p>x</p>', 'new', 'api-mid', 'test', ?)`)
      .run(HASH("b"), NOW),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => db.prepare(`INSERT INTO mail_draft_revisions
      (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json,
       subject, html_body, mode, created_by, created_at)
      VALUES ('dv_bad_reply', 'dr_test', 2, ?, '[]', '[]', '[]', 'bad', '<p>x</p>', 'reply', 'test', ?)`)
      .run(HASH("c"), NOW),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => db.prepare(`INSERT INTO mail_draft_revisions
      (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json,
       subject, html_body, mode, created_by, created_at)
      VALUES ('dv_bad_json', 'dr_test', 2, ?, '{"no": "array"}', '[]', '[]', 'bad', '<p>x</p>', 'new', 'test', ?)`)
      .run(HASH("d"), NOW),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => db.prepare(`INSERT INTO mail_draft_revisions
      (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json,
       subject, html_body, mode, created_by, created_at)
      VALUES ('dv_duplicate_no', 'dr_test', 1, ?, '[]', '[]', '[]', 'bad', '<p>x</p>', 'new', 'test', ?)`)
      .run(HASH("e"), NOW),
    /UNIQUE constraint failed/,
  );

  seedResource(db, { resourceId: "res_managed", hash: HASH("m") });
  seedResource(db, { resourceId: "res_external", storageClass: "external_legacy", hash: HASH("x") });
  db.prepare(`INSERT INTO mail_draft_revision_attachments
    (revision_id, attachment_order, resource_id, filename, media_type, size, content_hash)
    VALUES ('dv_test', 0, 'res_managed', 'report.pdf', 'application/pdf', 3, ?)`).run(HASH("m"));
  assert.throws(
    () => db.prepare(`INSERT INTO mail_draft_revision_attachments
      (revision_id, attachment_order, resource_id, filename, media_type, size, content_hash)
      VALUES ('dv_test', 1, 'res_external', 'legacy.pdf', 'application/pdf', 3, ?)`)
      .run(HASH("x")),
    /DRAFT_ATTACHMENT_RESOURCE_NOT_MANAGED/,
  );
  assert.throws(
    () => db.prepare("UPDATE mail_draft_revision_attachments SET filename = 'changed' WHERE revision_id = 'dv_test'").run(),
    /DRAFT_ATTACHMENT_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM mail_draft_revision_attachments WHERE revision_id = 'dv_test'").run(),
    /DRAFT_ATTACHMENT_IMMUTABLE/,
  );

  db.prepare(`INSERT INTO mail_draft_events
    (event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at)
    VALUES ('de_created', 'dr_test', 'dv_test', 'created', ?, '{}', 'test', ?)`).run(HASH("p"), NOW);
  for (const eventType of [
    "revised", "approval_requested", "approval_confirmed", "confirmation_invalidated",
    "sending", "sent", "sent_unverified", "failed", "cancelled",
  ]) {
    assert.doesNotThrow(() => db.prepare(`INSERT INTO mail_draft_events
      (event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at)
      VALUES (?, 'dr_test', 'dv_test', ?, ?, '{}', 'test', ?)`).run(`de_${eventType}`, eventType, HASH("q"), NOW));
  }
  assert.throws(
    () => db.prepare("UPDATE mail_draft_events SET actor = 'changed' WHERE event_id = 'de_created'").run(),
    /MAIL_DRAFT_EVENT_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM mail_draft_events WHERE event_id = 'de_created'").run(),
    /MAIL_DRAFT_EVENT_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare(`INSERT INTO mail_draft_events
      (event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at)
      VALUES ('de_bad_event', 'dr_test', 'dv_test', 'unknown', ?, '{}', 'test', ?)`)
      .run(HASH("r"), NOW),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => db.prepare("UPDATE mail_draft_revisions SET subject = 'changed' WHERE revision_id = 'dv_test'").run(),
    /MAIL_DRAFT_REVISION_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM mail_draft_revisions WHERE revision_id = 'dv_test'").run(),
    /MAIL_DRAFT_REVISION_IMMUTABLE/,
  );
  db.close();
});

test("016 upgrades a database at 015 and is a zero-side-effect no-op when repeated", () => {
  const db = createDatabase(":memory:");
  const beforeDrafts = definitionsThrough("015-direct-knowledge-foundation");
  runMigrationsUnlocked(db, { appVersion: "2.2.0", definitions: beforeDrafts, now: NOW });
  db.prepare(`INSERT INTO workspace_resources
    (resource_id, version, kind, storage_class, object_hash, media_type, size, sensitivity,
     availability, lifecycle_state, created_at, updated_at)
    VALUES ('res_before_drafts', 1, 'attachment', 'managed_object', ?, 'text/plain', 1,
      'normal', 'available', 'active', ?, ?)`).run(HASH("z"), NOW, NOW);

  const upgrade = runMigrationsUnlocked(db, { appVersion: "2.2.0", definitions: definitionsThrough(DRAFT_MIGRATION_ID), now: NOW });
  assert.deepEqual(upgrade.applied_ids, [DRAFT_MIGRATION_ID]);
  assert.equal(db.prepare("SELECT object_hash FROM workspace_resources WHERE resource_id = 'res_before_drafts'").get().object_hash, HASH("z"));
  const snapshot = db.prepare(`SELECT type, name, sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all();
  const second = runMigrationsUnlocked(db, { appVersion: "2.2.0", definitions: definitionsThrough(DRAFT_MIGRATION_ID), now: "2026-09-05T00:01:00.000Z" });
  assert.deepEqual(second.applied_ids, []);
  assert.deepEqual(second.repaired_ids, []);
  assert.deepEqual(second.side_effects, []);
  assert.deepEqual(db.prepare(`SELECT type, name, sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all(), snapshot);
  db.close();
});

test("016 verifier repairs a missing immutable trigger without changing draft data", () => {
  const db = createDatabase(":memory:");
  runMigrationsUnlocked(db, { appVersion: "2.2.0", now: NOW });
  seedDraft(db);
  db.prepare("DROP TRIGGER mail_draft_events_immutable_update").run();
  const report = runMigrationsUnlocked(db, { appVersion: "2.2.0", now: NOW });
  assert.deepEqual(report.repaired_ids, [DRAFT_MIGRATION_ID]);
  assert.equal(objectCount(db, "trigger", "mail_draft_events_immutable_update"), 1);
  assert.equal(db.prepare("SELECT subject FROM mail_draft_revisions WHERE revision_id = 'dv_test'").get().subject, "Test subject");
  db.close();
});
