import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `src/paths.js` captures ZYMAIL_HOME when it is first imported, and both the
// attachment root and the object store derive from it. Sandbox the home
// directory before the modules under test are loaded.
const home = await mkdtemp(join(tmpdir(), "zy-mail-attachment-resource-"));
process.env.ZYMAIL_HOME = home;

const { createResourceTestDb } = await import("./helpers/v2-resource-fixtures.js");
const { registerEmailAttachmentResource } = await import("../src/services/email-attachment-resource.js");
const { WorkspaceError } = await import("../src/workspace/errors.js");

const ATTACHMENT_BYTES = Buffer.from("managed attachment bytes");
const STORED_PATH = "email-1/21-report.pdf";

async function fixture(t) {
  const db = createResourceTestDb();
  await mkdir(join(home, "data", "attachments", "email-1"), { recursive: true });
  await writeFile(join(home, "data", "attachments", STORED_PATH), ATTACHMENT_BYTES);
  db.prepare("INSERT INTO emails (id, message_id, subject, from_addr, date, direction) VALUES (?, ?, ?, ?, ?, ?)")
    .run(1, "<attachment@example.invalid>", "With attachment", "alice@example.invalid", "2026-09-01T09:00:00+08:00", "inbound");
  db.prepare(`INSERT INTO attachments (id, email_id, filename, mime_type, size, parsed_path)
      VALUES (?, ?, ?, ?, ?, ?)`)
    .run(21, 1, "report.pdf", "application/pdf", ATTACHMENT_BYTES.byteLength, STORED_PATH);
  t.after(() => db.close());
  return { db };
}

test("registers a never-materialized attachment and links it back to the attachment row", async (t) => {
  const { db } = await fixture(t);

  const result = await registerEmailAttachmentResource({ db, attachmentId: 21 });

  assert.equal(result.already_registered, false);
  assert.match(result.resource_id, /^rs_[a-z2-7]{26}$/);

  // The bug this covers: the final UPDATE named a column the attachments table
  // does not have, so the resource was committed while the row stayed unlinked.
  const row = db.prepare("SELECT resource_id FROM attachments WHERE id = 21").get();
  assert.equal(row.resource_id, result.resource_id);

  const resource = db
    .prepare("SELECT kind, storage_class, media_type, size_bytes, lifecycle_state FROM workspace_resources WHERE resource_id = ?")
    .get(result.resource_id);
  assert.equal(resource.kind, "attachment");
  // V2 spells this 'object'. Registering through the resource service is what
 // makes the link survive at all: the old catalog wrote 'managed_object', which
 // no consumer on the V2 table recognises.
  assert.equal(resource.storage_class, "object");
  assert.equal(resource.media_type, "application/pdf");
  assert.equal(resource.size_bytes, ATTACHMENT_BYTES.byteLength);
  assert.equal(resource.lifecycle_state, "active");
});

test("re-registering a materialized attachment is idempotent", async (t) => {
  const { db } = await fixture(t);

  const first = await registerEmailAttachmentResource({ db, attachmentId: 21 });
  const second = await registerEmailAttachmentResource({ db, attachmentId: 21 });

  assert.equal(second.already_registered, true);
  assert.equal(second.resource_id, first.resource_id);

  const total = db.prepare("SELECT COUNT(*) AS total FROM workspace_resources").get();
  assert.equal(total.total, 1);
});

test("fails with an actionable code when the attachment has no readable local file", async (t) => {
  const { db } = await fixture(t);
  db.prepare("UPDATE attachments SET parsed_path = ? WHERE id = 21").run("email-1/missing.pdf");

  await assert.rejects(
    () => registerEmailAttachmentResource({ db, attachmentId: 21 }),
    (error) => {
      assert.ok(error instanceof WorkspaceError);
      assert.equal(error.code, "ATTACHMENT_FILE_UNAVAILABLE");
      assert.equal(error.status, 409);
      return true;
    },
  );
});

test("fails with an actionable code for an unknown attachment", async (t) => {
  const { db } = await fixture(t);

  await assert.rejects(
    () => registerEmailAttachmentResource({ db, attachmentId: 999 }),
    (error) => {
      assert.ok(error instanceof WorkspaceError);
      assert.equal(error.code, "ATTACHMENT_NOT_FOUND");
      assert.equal(error.status, 404);
      return true;
    },
  );
});
