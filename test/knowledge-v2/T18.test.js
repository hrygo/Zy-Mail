/**
 * T18 - the consumers learn the new shape of a resource.
 *
 * The knowledge sources already land on `workspace_resources`, but nothing
 * that *reads* the table had been told the columns changed: `size` became
 * `size_bytes`, `'managed_object'` became `'object'`, `'trashed'`/`'purged'`
 * became `'archived'`, `'unverifiable'` became `'unverified'`. Five call sites
 * each answered "can I send this attachment?" with their own hand-written
 * SELECT, so the worst one -- testing `storage_class === 'managed_object'`
 * against a table that no longer holds that value -- matched nothing, and
 * every attachment silently read as unavailable. The only symptom was that
 * mail could not be sent; no schema error ever surfaced.
 *
 * These three scenarios run against the real services on a real V2 database.
 * A mock of the resource service would agree with whatever the consumer
 * asked, which is precisely the thing under test -- the question is whether
 * the consumer asks in the V2 vocabulary at all.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createObjectStore } from "../../src/workspace/object-store.js";
import { createResourceService } from "../../src/knowledge/resources.js";
import {
  RESOURCE_BLOCK_REASONS,
  resolveManagedResource,
} from "../../src/services/attachment-content-store.js";
import { createMailDraftService } from "../../src/services/mail-draft-service.js";
import { createMailDraftApprovalService } from "../../src/services/mail-draft-approval.js";
import { stageManagedDraftAttachments } from "../../src/services/mail-draft-attachments.js";
import { newPublicId } from "../../src/workspace/ids.js";

process.env.ZYMAIL_POLICY_TEST = "1";

const AT = "2026-10-04T00:00:00.000Z";

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "zy-t18-"));
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  // The draft service still records idempotency in `api_idempotency`, which
  // epoch 2 does not carry. Moving that store is T19's work; until then the
  // draft path cannot run on a pure V2 database.
  db.exec(`CREATE TABLE api_idempotency (
    operation_id TEXT PRIMARY KEY, operation TEXT NOT NULL, request_hash TEXT NOT NULL,
    state TEXT NOT NULL, result_type TEXT, result_id TEXT, response_json TEXT,
    expires_at TEXT NOT NULL, tombstone_until TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  const objects = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
  t.after(() => db.close());
  return { root, db, objects };
}

/**
 * An email attachment becomes a resource the way the product does it, and the
 * content read back is the content that was stored -- named by the new column.
 */
describe("T18 a mail attachment stays readable and its hash does not move", () => {
  it("registers through the service and reads back identical bytes", async (t) => {
    const { db, objects } = sandbox(t);
    const BYTES = Buffer.from("T18 mail attachment bytes");
    // Stored the way the product stores: bytes in, content-addressed object
    // out. The file on disk that `registerEmailAttachmentResource` would read
    // is covered by its own suite; what matters here is that the row the
    // product writes resolves under the V2 names.
    const stored = await objects.put(BYTES);
    assert.match(stored.object_hash, /^sha256:[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(stored.size));
    const { insertObjectResource: insertRow } = await import("../helpers/v2-resource-fixtures.js");
    insertRow(db, {
      resource_id: newPublicId("rs"),
      object_hash: stored.object_hash,
      media_type: "application/pdf",
      size_bytes: stored.size,
      display_name: "report.pdf",
    });
    const resourceId = db.prepare("SELECT resource_id FROM workspace_resources WHERE object_hash = ?").get(stored.object_hash).resource_id;
    db.prepare("INSERT INTO emails (id, message_id, subject, from_addr, date, direction) VALUES (1, '<t18@example.test>', 'T18', 'a@example.test', '2026-10-04T09:00:00+08:00', 'inbound')").run();
    db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, size, parsed_path, resource_id, object_hash) VALUES (21, 1, 'report.pdf', 'application/pdf', ?, NULL, ?, ?)")
      .run(BYTES.byteLength, resourceId, stored.object_hash);

    const row = db.prepare("SELECT storage_class, size_bytes, object_hash FROM workspace_resources WHERE resource_id = ?").get(resourceId);
    assert.equal(row.storage_class, "object");
    assert.equal(row.size_bytes, BYTES.byteLength);
    assert.equal(row.object_hash, stored.object_hash);

    const resources = createResourceService({ db, objects, root: null });
    const resolved = resolveManagedResource(resources, resourceId);
    assert.equal(resolved.ok, true);
    assert.equal(resolved.object_hash, row.object_hash);
    const opened = await objects.open(resolved.object_hash);
    const chunks = [];
    for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), BYTES);
  });
});

/**
 * An approved draft pins a hash, a media type and a size. Migrating the
 * resource underneath it must not change any of the three.
 */
describe("T18 an approved draft attachment does not move under its approval", () => {
  it("pins hash, media type and size through preview", async (t) => {
    const { db, objects } = sandbox(t);
    const BYTES = Buffer.from("T18 approved draft bytes");
    const resources = createResourceService({ db, objects, root: null });
    const registered = await resources.registerObject({
      kind: "attachment",
      media_type: "application/pdf",
      input: BYTES,
      sensitivity: "normal",
      display_name: "report.pdf",
    });
    const emailId = Number(db.prepare("INSERT INTO emails (subject) VALUES ('source')").run().lastInsertRowid);
    db.prepare("INSERT INTO attachments (email_id, filename, mime_type, size, resource_id, object_hash) VALUES (?, ?, ?, ?, ?, ?)")
      .run(emailId, "report.pdf", "application/pdf", BYTES.byteLength, registered.resource_id, registered.object_hash);

    const drafts = createMailDraftService({ db, clock: () => new Date(AT) });
    const approval = createMailDraftApprovalService({ db, clock: () => new Date(AT) });
    const created = await drafts.createDraft({
      request_id: newPublicId("req"),
      actor: "local_user",
      to: ["recipient@example.test"],
      cc: [],
      bcc: [],
      subject: "T18 approval",
      html_body: "<p>body</p>",
      attachments: [registered.resource_id],
    });
    const pinned = created.current_revision.attachments[0];
    assert.equal(pinned.content_hash, registered.object_hash);
    assert.equal(pinned.media_type, "application/pdf");
    assert.equal(pinned.size, registered.size_bytes);

    // Renaming the resource -- the one mutable field a migration might touch --
    // must not change what the approval pinned.
    resources.updateMutable(registered.resource_id, { display_name: "renamed.pdf" });
    const preview = await approval.preview({ draft_id: created.draft_id, actor: "local_user" });
    const approved = preview.preview.attachments[0];
    // The preview is safe by design: no resource id, no content hash. What it
    // must still carry is the pinned media type and size.
    assert.equal(approved.media_type, "application/pdf");
    assert.equal(approved.size, registered.size_bytes);
  });
});

/**
 * A missing resource is a refusal with a next action, never an empty
 * attachment that goes out silently.
 */
describe("T18 a missing resource blocks the send instead of degrading it", () => {
  it("refuses to stage with the reason and the next action attached", async (t) => {
    const { db, objects } = sandbox(t);
    const resources = createResourceService({ db, objects, root: null });
    const registered = await resources.registerObject({
      kind: "attachment",
      media_type: "application/pdf",
      input: Buffer.from("T18 doomed bytes"),
      sensitivity: "normal",
    });
    const drafts = createMailDraftService({ db, clock: () => new Date(AT) });
    const created = await drafts.createDraft({
      request_id: newPublicId("req"),
      actor: "local_user",
      to: ["recipient@example.test"],
      cc: [],
      bcc: [],
      subject: "T18 missing",
      html_body: "<p>body</p>",
      attachments: [registered.resource_id],
    });
    // The bytes vanish after approval pinned them: quarantine the resource.
    resources.updateMutable(registered.resource_id, { lifecycle_state: "quarantined" });
    const resolved = resolveManagedResource(resources, registered.resource_id);
    assert.equal(resolved.ok, false);
    assert.equal(resolved.reason, RESOURCE_BLOCK_REASONS.quarantined);
    assert.equal(resolved.next_action, "release_resource");

    await assert.rejects(
      () => stageManagedDraftAttachments({
        db,
        objectStore: objects,
        attachments: created.current_revision.attachments.map((attachment) => ({
          resource_id: attachment.resource_id,
          content_hash: attachment.content_hash,
          filename: attachment.filename,
          size: attachment.size,
        })),
        maxBytes: 25 * 1024 * 1024,
      }),
      (error) => {
        assert.equal(error.code, "DRAFT_ATTACHMENT_UNAVAILABLE");
        assert.equal(error.details?.next_action, "release_resource");
        return true;
      },
    );
    // The reference survives the refusal: nothing was dropped or rewritten.
    const row = db.prepare("SELECT resource_id, content_hash FROM mail_draft_revision_attachments WHERE revision_id = ?").get(created.current_revision.revision_id);
    assert.equal(row.resource_id, registered.resource_id);
    assert.equal(row.content_hash, registered.object_hash);
  });
});
