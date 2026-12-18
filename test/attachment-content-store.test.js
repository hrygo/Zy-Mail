import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { createResourceTestDb } from "./helpers/v2-resource-fixtures.js";
import { createAttachmentContentStore } from "../src/services/attachment-content-store.js";
import { createResourceService } from "../src/knowledge/resources.js";
import { createObjectStore } from "../src/workspace/object-store.js";

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test("reads managed attachment content first and legacy parsed_path through the same adapter", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-attachment-content-"));
  const attachmentRoot = join(root, "attachments");
  await mkdir(attachmentRoot);
  const objectStore = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
  const db = createResourceTestDb();
  t.after(() => db.close());
  db.prepare("INSERT INTO emails (id, subject) VALUES (1, 'content')").run();
  await writeFile(join(attachmentRoot, "legacy.txt"), "legacy bytes");
  const managed = await createResourceService({ db, objects: objectStore, root: null }).registerObject({
    kind: "attachment", media_type: "text/plain", input: Buffer.from("managed bytes"), sensitivity: "normal",
  });
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path, resource_id, size) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(1, 1, "managed.txt", "text/plain", null, managed.resource_id, 12);
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path, size) VALUES (?, ?, ?, ?, ?, ?)")
    .run(2, 1, "legacy.txt", "text/plain", "legacy.txt", 12);
  const store = createAttachmentContentStore({ db, objectStore, root: attachmentRoot, roots: [attachmentRoot] });

  const managedOnlyContent = await store.openManagedOnly(1);
  assert.equal(managedOnlyContent.storage_class, "managed_object");
  assert.equal(managedOnlyContent.resource_id, managed.resource_id);
  assert.equal(managedOnlyContent.object_hash, managed.object_hash);
  assert.equal(managedOnlyContent.media_type, "text/plain");
  assert.equal(managedOnlyContent.filename, "managed.txt");
  assert.equal(managedOnlyContent.size, Buffer.byteLength("managed bytes"));
  assert.deepEqual(await collect(managedOnlyContent.stream), Buffer.from("managed bytes"));
  assert.equal(await objectStore.verify(managedOnlyContent.object_hash), true);

  const rangedManagedOnlyContent = await store.openManagedOnly(1, { start: 2, end: 8 });
  assert.equal(rangedManagedOnlyContent.start, 2);
  assert.equal(rangedManagedOnlyContent.end, 8);
  assert.equal(rangedManagedOnlyContent.length, 7);
  assert.deepEqual(await collect(rangedManagedOnlyContent.stream), Buffer.from("naged b"));

  const managedContent = await store.open(1);
  assert.equal(managedContent.storage_class, "managed_object");
  assert.deepEqual(await collect(managedContent.stream), Buffer.from("managed bytes"));
  const legacyContent = await store.open(2);
  assert.equal(legacyContent.storage_class, "external_legacy");
  assert.deepEqual(await collect(legacyContent.stream), Buffer.from("legacy bytes"));
});

test("fails closed for an unavailable managed attachment even when parsed_path exists", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-attachment-content-"));
  const attachmentRoot = join(root, "attachments");
  await mkdir(attachmentRoot);
  await writeFile(join(attachmentRoot, "legacy.txt"), "legacy bytes");
  const objectStore = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
  const db = createResourceTestDb();
  t.after(() => db.close());
  db.prepare("INSERT INTO emails (id, subject) VALUES (1, 'content')").run();
  const managed = await createResourceService({ db, objects: objectStore, root: null }).registerObject({
    kind: "attachment", media_type: "text/plain", input: Buffer.from("managed bytes"), sensitivity: "normal",
  });
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path, resource_id, size) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(3, 1, "managed.txt", "text/plain", "legacy.txt", managed.resource_id, 12);
  db.prepare("UPDATE workspace_resources SET availability = 'missing' WHERE resource_id = ?").run(managed.resource_id);
  let legacyRead = false;
  const store = createAttachmentContentStore({
    db,
    objectStore,
    root: attachmentRoot,
    roots: [attachmentRoot],
    beforeStream: async () => { legacyRead = true; },
  });

  await assert.rejects(() => store.openManagedOnly(3), (error) => error.code === "ATTACHMENT_UNAVAILABLE");
  assert.equal(legacyRead, false);
});

test("reports an external legacy file change instead of returning a false fixed read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-attachment-content-"));
  const attachmentRoot = join(root, "attachments");
  await mkdir(attachmentRoot);
  await writeFile(join(attachmentRoot, "legacy.txt"), "before");
  const db = createResourceTestDb();
  t.after(() => db.close());
  db.prepare("INSERT INTO emails (id, subject) VALUES (1, 'content')").run();
  db.prepare("INSERT INTO attachments (id, email_id, filename, parsed_path) VALUES (2, 1, 'legacy.txt', 'legacy.txt')").run();
  const store = createAttachmentContentStore({ db, root: attachmentRoot, roots: [attachmentRoot], beforeStream: async () => writeFile(join(attachmentRoot, "legacy.txt"), "after") });

  await assert.rejects(() => store.open(2).then((descriptor) => collect(descriptor.stream)), (error) => error.code === "EXTERNAL_CONTENT_CHANGED");
});
