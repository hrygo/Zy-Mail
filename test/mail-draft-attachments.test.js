import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { createSchemaV2 } from "../src/db/schema-v2.js";
import {
  cleanupManagedDraftAttachmentStage,
  stageManagedDraftAttachments,
} from "../src/services/mail-draft-attachments.js";
import { createObjectStore } from "../src/workspace/object-store.js";

const now = "2026-09-05T00:00:00.000Z";

function contentHash(value) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/** The object store's own key layout, which the V2 table requires alongside the hash. */
function objectKey(objectHash) {
  const hex = objectHash.replace(/^sha256:/, "");
  return `sha256/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zymail-mail-draft-attachments-"));
  const db = createDatabase(":memory:");
  // The V2 schema, because the consumers now read resources through the V2
  // interface. `initSchema` still produces V1 and is switched in at T23.
  createSchemaV2(db, { appVersion: "test" });
  const objectStore = createObjectStore({
    root: join(root, "objects"),
    tmpRoot: join(root, "object-tmp"),
  });
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { db, objectStore, root, stagingRoot: join(root, "staging") };
}

async function seedResource({ db, objectStore, resourceId, bytes, storageClass = "object", availability = "available", lifecycleState = "active", objectHash = null, size = bytes.length }) {
  const expectedHash = objectHash || contentHash(bytes);
  if (!objectHash) await objectStore.put(bytes, { expectedHash });
  db.prepare(`INSERT INTO workspace_resources
    (resource_id, version, kind, storage_class, object_hash, object_key, media_type, size_bytes,
     sensitivity, availability, lifecycle_state, created_at, updated_at)
    VALUES (?, 1, 'attachment', ?, ?, ?, 'application/octet-stream', ?,
     'normal', ?, ?, ?, ?)`).run(
    resourceId,
    storageClass,
    expectedHash,
    objectKey(expectedHash),
    size,
    availability,
    lifecycleState,
    now,
    now,
  );
  return { resource_id: resourceId, content_hash: expectedHash, size };
}

function descriptor(resource, filename = "attachment.bin", overrides = {}) {
  return {
    resource_id: resource.resource_id,
    filename,
    media_type: "application/octet-stream",
    size: resource.size,
    content_hash: resource.content_hash,
    ...overrides,
  };
}

async function assertStageRootEmpty(stagingRoot) {
  try {
    assert.deepEqual(await readdir(stagingRoot), []);
  } catch (error) {
    assert.equal(error.code, "ENOENT");
  }
}

test("stages managed draft attachments in immutable order with duplicate-safe paths", async (t) => {
  const fixtureState = await fixture(t);
  const { db, objectStore, stagingRoot } = fixtureState;
  const firstBytes = Buffer.from("first attachment");
  const secondBytes = Buffer.from("second attachment");
  const first = await seedResource({ ...fixtureState, resourceId: "res-first", bytes: firstBytes });
  const second = await seedResource({ ...fixtureState, resourceId: "res-second", bytes: secondBytes });
  const before = db.prepare(`SELECT
    (SELECT COUNT(*) FROM mail_drafts) AS drafts,
    (SELECT COUNT(*) FROM mail_draft_revisions) AS revisions,
    (SELECT COUNT(*) FROM mail_draft_revision_attachments) AS attachments,
    (SELECT COUNT(*) FROM mail_draft_events) AS events`).get();

  const staged = await stageManagedDraftAttachments({
    db,
    objectStore,
    stagingRoot,
    attachments: [
      descriptor(first, "same.txt"),
      descriptor(second, "same.txt"),
      descriptor(first, "../report.pdf", { media_type: "application/pdf" }),
    ],
  });

  assert.equal(isAbsolute(staged.stageDir), true);
  assert.equal(staged.attachments.length, 3);
  assert.deepEqual(staged.manifest.map((item) => item.index), [0, 1, 2]);
  assert.deepEqual(staged.manifest.map((item) => item.resource_id), ["res-first", "res-second", "res-first"]);
  assert.deepEqual(staged.manifest.map((item) => item.filename), ["same.txt", "same.txt", "report.pdf"]);
  assert.notEqual(staged.attachments[0].path, staged.attachments[1].path);
  assert.deepEqual(await readFile(staged.attachments[0].path), firstBytes);
  assert.deepEqual(await readFile(staged.attachments[1].path), secondBytes);
  assert.deepEqual(await readFile(staged.attachments[2].path), firstBytes);
  for (const [index, attachment] of staged.attachments.entries()) {
    // The transport receives a descriptor so the upload layer can use the
    // stored filename and declared media type rather than inferring them.
    const { path } = attachment;
    assert.equal(dirname(path), join(staged.stageDir, String(index)));
    assert.equal(path.startsWith(`${staged.stageDir}${sep}`), true);
    assert.equal(staged.manifest[index].path, path);
    assert.equal(attachment.filename, staged.manifest[index].filename);
    assert.equal(staged.manifest[index].bytes, index === 1 ? secondBytes.length : firstBytes.length);
  }
  assert.deepEqual(db.prepare(`SELECT
    (SELECT COUNT(*) FROM mail_drafts) AS drafts,
    (SELECT COUNT(*) FROM mail_draft_revisions) AS revisions,
    (SELECT COUNT(*) FROM mail_draft_revision_attachments) AS attachments,
    (SELECT COUNT(*) FROM mail_draft_events) AS events`).get(), before);

  cleanupManagedDraftAttachmentStage(staged.stageDir, { stagingRoot });
  await assert.rejects(() => stat(staged.stageDir), { code: "ENOENT" });
  assert.doesNotThrow(() => cleanupManagedDraftAttachmentStage(staged.stageDir, { stagingRoot }));
});

test("cleanup refuses unmarked or out-of-root directories", async (t) => {
  const { root, stagingRoot } = await fixture(t);
  const unmarked = join(stagingRoot, "mail-draft-attachments-unmarked");
  await mkdir(unmarked, { recursive: true });

  assert.throws(
    () => cleanupManagedDraftAttachmentStage(unmarked, { stagingRoot }),
    (error) => error instanceof Error && error.code === "DRAFT_ATTACHMENT_STAGE_INVALID",
  );
  await stat(unmarked);

  assert.throws(
    () => cleanupManagedDraftAttachmentStage(root, { stagingRoot }),
    (error) => error instanceof Error && error.code === "DRAFT_ATTACHMENT_STAGE_INVALID",
  );
  await stat(root);
});

test("rejects missing or unavailable resources before reading their objects", async (t) => {
  const fixtureState = await fixture(t);
  const { db, objectStore, stagingRoot } = fixtureState;
  let openCalls = 0;
  const guardedStore = {
    async open(...args) {
      openCalls += 1;
      return objectStore.open(...args);
    },
  };
  const missingBytes = Buffer.from("missing");
  await assert.rejects(
    () => stageManagedDraftAttachments({
      db,
      objectStore: guardedStore,
      stagingRoot,
      attachments: [descriptor({ resource_id: "res-missing", content_hash: contentHash(missingBytes), size: missingBytes.length })],
    }),
    (error) => error.code === "DRAFT_ATTACHMENT_NOT_FOUND" && error.status === 404,
  );
  assert.equal(openCalls, 0);
  await assertStageRootEmpty(stagingRoot);

  const bytes = Buffer.from("unavailable");
  const resource = await seedResource({ ...fixtureState, resourceId: "res-unavailable", bytes, availability: "missing" });
  await assert.rejects(
    () => stageManagedDraftAttachments({
      db,
      objectStore: guardedStore,
      stagingRoot,
      attachments: [descriptor(resource)],
    }),
    (error) => error.code === "DRAFT_ATTACHMENT_UNAVAILABLE" && error.status === 409,
  );
  assert.equal(openCalls, 0);
  await assertStageRootEmpty(stagingRoot);

  // `'trashed'` was a V1 lifecycle value; V2 folded it into `'archived'`. Both
  // are "still here, not sendable", and neither may reach the object store.
  for (const lifecycleState of ["archived", "quarantined"]) {
    db.prepare("UPDATE workspace_resources SET availability = 'available', lifecycle_state = ? WHERE resource_id = ?")
      .run(lifecycleState, resource.resource_id);
    await assert.rejects(
      () => stageManagedDraftAttachments({
        db,
        objectStore: guardedStore,
        stagingRoot,
        attachments: [descriptor(resource)],
      }),
      // The refusal names what to do about it, because "unavailable" alone
      // cannot tell a quarantine -- which a person can release -- from an
      // import that is simply gone.
      (error) => error.code === "DRAFT_ATTACHMENT_UNAVAILABLE"
        && error.status === 409
        && error.details.next_action === (lifecycleState === "quarantined" ? "release_resource" : "restore_resource"),
    );
    assert.equal(openCalls, 0);
    await assertStageRootEmpty(stagingRoot);
  }
});

test("rejects stale revision metadata before opening a managed object", async (t) => {
  const fixtureState = await fixture(t);
  const { db, objectStore, stagingRoot } = fixtureState;
  const bytes = Buffer.from("stable bytes");
  const resource = await seedResource({ ...fixtureState, resourceId: "res-stable", bytes });
  let openCalls = 0;
  const guardedStore = {
    async open(...args) {
      openCalls += 1;
      return objectStore.open(...args);
    },
  };

  await assert.rejects(
    () => stageManagedDraftAttachments({
      db,
      objectStore: guardedStore,
      stagingRoot,
      attachments: [descriptor(resource, "stable.bin", { content_hash: contentHash(Buffer.from("other bytes")) })],
    }),
    (error) => error.code === "DRAFT_ATTACHMENT_SNAPSHOT_MISMATCH" && error.status === 409,
  );
  await assert.rejects(
    () => stageManagedDraftAttachments({
      db,
      objectStore: guardedStore,
      stagingRoot,
      attachments: [descriptor(resource, "stable.bin", { size: bytes.length - 1 })],
    }),
    (error) => error.code === "DRAFT_ATTACHMENT_SNAPSHOT_MISMATCH" && error.status === 409,
  );
  assert.equal(openCalls, 0);
  await assertStageRootEmpty(stagingRoot);
});

test("detects corrupted bytes, stream failures, and oversize objects and cleans the whole stage", async (t) => {
  const fixtureState = await fixture(t);
  const { db, stagingRoot } = fixtureState;
  const expectedBytes = Buffer.from("expected content");
  const resource = await seedResource({
    ...fixtureState,
    resourceId: "res-corrupted",
    bytes: expectedBytes,
    objectHash: contentHash(expectedBytes),
    size: expectedBytes.length,
  });
  const corruptedStore = {
    async open() {
      return { stream: Readable.from([Buffer.from("corrupt content")]) };
    },
  };
  await assert.rejects(
    () => stageManagedDraftAttachments({
      db,
      objectStore: corruptedStore,
      stagingRoot,
      attachments: [descriptor(resource)],
    }),
    (error) => error.code === "DRAFT_ATTACHMENT_CONTENT_CORRUPTED" && error.status === 422,
  );
  await assertStageRootEmpty(stagingRoot);

  const streamFailure = new Error("stream failed at /private/object-key");
  const failingStore = {
    async open() {
      return {
        stream: (async function* failingStream() {
          yield Buffer.from("partial");
          throw streamFailure;
        })(),
      };
    },
  };
  await assert.rejects(
    () => stageManagedDraftAttachments({
      db,
      objectStore: failingStore,
      stagingRoot,
      attachments: [descriptor(resource)],
    }),
    (error) => error.code === "DRAFT_ATTACHMENT_STREAM_FAILED"
      && error.status === 503
      && !error.message.includes("/private/object-key")
      && !JSON.stringify(error.toPublic()).includes("/private/object-key"),
  );
  await assertStageRootEmpty(stagingRoot);

  let openCalls = 0;
  const oversizedStore = {
    async open() {
      openCalls += 1;
      return { stream: Readable.from([expectedBytes]) };
    },
  };
  await assert.rejects(
    () => stageManagedDraftAttachments({
      db,
      objectStore: oversizedStore,
      stagingRoot,
      maxBytes: expectedBytes.length - 1,
      attachments: [descriptor(resource)],
    }),
    (error) => error.code === "DRAFT_ATTACHMENT_TOO_LARGE" && error.status === 413,
  );
  assert.equal(openCalls, 0);
  await assertStageRootEmpty(stagingRoot);
});

test("rejects a size mismatch even when the content hash matches", async (t) => {
  const fixtureState = await fixture(t);
  const { db, stagingRoot } = fixtureState;
  const bytes = Buffer.from("sixteen");
  const resource = await seedResource({ ...fixtureState, resourceId: "res-size", bytes, size: 3, objectHash: contentHash(bytes) });
  const objectStore = {
    async open() {
      return { stream: Readable.from([bytes]) };
    },
  };

  await assert.rejects(
    () => stageManagedDraftAttachments({
      db,
      objectStore,
      stagingRoot,
      attachments: [descriptor(resource)],
    }),
    (error) => error.code === "DRAFT_ATTACHMENT_CONTENT_CORRUPTED" && error.status === 422,
  );
  await assertStageRootEmpty(stagingRoot);
});
