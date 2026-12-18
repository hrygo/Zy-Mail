/**
 * T05 - one resource identity, whatever kind of bytes it holds.
 *
 * The three acceptance cases here are all ways a resource store can quietly lie.
 * A rename that changes the hash makes every citation of that file unverifiable.
 * New bytes landing on a resource an approved draft already points at means the
 * attachment a person signed off on is not the attachment that gets sent. And a
 * path that escapes the root, an object abandoned by a crash, or a file that is
 * simply gone must each be reported as what they are -- none of them may come
 * back as an empty success.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createObjectStore } from "../../src/workspace/object-store.js";
import {
  createResourceService,
  resolveExistingResourcePath,
  resourceReferences,
  resourceStatus,
  toStoredResourcePath,
} from "../../src/knowledge/resources.js";

const temporaries = [];
after(() => {
  for (const dir of temporaries) rmSync(dir, { recursive: true, force: true });
});

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "zymail-knowledge-v2-t05-"));
  temporaries.push(root);
  const objectRoot = resolve(root, "objects");
  const tmpRoot = resolve(root, "staging");
  const fileRoot = resolve(root, "files");
  mkdirSync(fileRoot, { recursive: true });
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  const objects = createObjectStore({ root: objectRoot, tmpRoot, randomBytes });
  return { root, objectRoot, tmpRoot, fileRoot, db, objects };
}

function service(box) {
  return createResourceService({ db: box.db, objects: box.objects, root: box.fileRoot });
}

const BYTES = Buffer.from("这是合成的测试资源内容。", "utf8");

describe("T05 renaming does not change what the bytes are", () => {
  it("keeps the same content identity across a rename", async () => {
    const box = sandbox();
    const resources = service(box);
    const created = await resources.registerObject({
      input: BYTES,
      kind: "attachment",
      media_type: "text/plain",
      display_name: "原始名称.txt",
    });
    const before = await resources.inspect(created.resource_id);
    resources.updateMutable(created.resource_id, { display_name: "新名称.txt" }, {
      audit: [{ event_type: "resource_renamed", actor: "local-human" }],
    });
    const after = await resources.inspect(created.resource_id);
    assert.equal(after.object_hash, before.object_hash);
    assert.equal(after.status, "available");
    assert.equal(box.db.prepare("SELECT display_name FROM workspace_resources WHERE resource_id = ?").get(created.resource_id).display_name, "新名称.txt");
    box.db.close();
  });

  it("records a rename as an event rather than silently changing it", async () => {
    const box = sandbox();
    const resources = service(box);
    const created = await resources.registerObject({ input: BYTES, kind: "attachment", media_type: "text/plain" });
    resources.updateMutable(created.resource_id, { display_name: "改名.txt" }, {
      audit: [{ event_type: "resource_renamed", actor: "local-human" }],
    });
    const events = box.db.prepare("SELECT event_type FROM workspace_events WHERE aggregate_id = ?").all(created.resource_id);
    assert.deepEqual(events.map((row) => row.event_type), ["resource_renamed"]);
    box.db.close();
  });

  it("refuses to rewrite content identity even when the row is updated directly", async () => {
    const box = sandbox();
    const resources = service(box);
    const created = await resources.registerObject({ input: BYTES, kind: "attachment", media_type: "text/plain" });
    assert.throws(
      () => box.db.prepare("UPDATE workspace_resources SET object_hash = 'sha256:" + "0".repeat(64) + "' WHERE resource_id = ?").run(created.resource_id),
      /RESOURCE_CONTENT_IMMUTABLE/,
    );
    assert.throws(
      () => resources.updateMutable(created.resource_id, { object_hash: "sha256:" + "1".repeat(64) }),
      (error) => error.code === "RESOURCE_CONTENT_IMMUTABLE",
    );
    box.db.close();
  });
});

describe("T05 approved bytes cannot be replaced", () => {
  function approveDraftAttachment(box, resourceId, draftId = "dr_approved") {
    const contentHash = `sha256:${createHash("sha256").update(BYTES).digest("hex")}`;
    // A draft the user has approved and not yet sent: exactly the state where
    // swapping the bytes underneath it would be a lie.
    // A revision points back at its draft immediately, while the draft's pointer
    // at its revision is checked by a BEFORE INSERT trigger. So the only order
    // that works is the real one: empty draft, then a revision, then approval.
    box.db.prepare(
      `INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at)
       VALUES (?, 1, 'draft', '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z')`,
    ).run(draftId);
    box.db.prepare(
      `INSERT INTO mail_draft_revisions
         (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json,
          subject, html_body, mode, created_by, created_at)
       VALUES (?, ?, 1, ?, '[]', '[]', '[]', '已批准的草稿', '<p>正文</p>', 'new', 'local-human', '2026-10-04T00:00:00.000Z')`,
    ).run(`dr_${draftId}_r1`, draftId, contentHash);
    box.db.prepare(
      `INSERT INTO mail_draft_revision_attachments
         (revision_id, attachment_order, resource_id, filename, media_type, size, content_hash)
       VALUES (?, 0, ?, '附件.txt', 'text/plain', ?, ?)`,
    ).run(`dr_${draftId}_r1`, resourceId, BYTES.length, contentHash);
    box.db.prepare(
      `UPDATE mail_drafts
          SET current_revision_id = ?, approved_revision_id = ?, approved_content_hash = ?,
              approval_confirmed_at = '2026-10-04T00:00:00.000Z', status = 'awaiting_confirmation',
              updated_at = '2026-10-04T00:00:00.000Z'
        WHERE draft_id = ?`,
    ).run(`dr_${draftId}_r1`, `dr_${draftId}_r1`, contentHash, draftId);
  }

  it("refuses new bytes under a resource an approved draft references", async () => {
    const box = sandbox();
    const resources = service(box);
    const created = await resources.registerObject({ input: BYTES, kind: "attachment", media_type: "text/plain" });
    approveDraftAttachment(box, created.resource_id);
    assert.equal(resourceReferences(box.db, created.resource_id).length, 1);

    await assert.rejects(
      () => resources.registerObject({
        resource_id: created.resource_id,
        input: Buffer.from("不同的内容", "utf8"),
        kind: "attachment",
        media_type: "text/plain",
      }),
      (error) => error.code === "RESOURCE_CONTENT_IMMUTABLE",
    );
    const still = await resources.inspect(created.resource_id);
    assert.equal(still.object_hash, created.object_hash);
    box.db.close();
  });

  it("treats re-registering the identical bytes as a retry, not a conflict", async () => {
    const box = sandbox();
    const resources = service(box);
    const created = await resources.registerObject({ input: BYTES, kind: "attachment", media_type: "text/plain" });
    const again = await resources.registerObject({
      resource_id: created.resource_id,
      input: BYTES,
      kind: "attachment",
      media_type: "text/plain",
    });
    assert.equal(again.created, false);
    assert.equal(again.object_hash, created.object_hash);
    box.db.close();
  });

  it("counts a historical source as a reference too", async () => {
    const box = sandbox();
    const resources = service(box);
    const created = await resources.registerObject({ input: BYTES, kind: "attachment", media_type: "text/plain" });
    box.db.prepare(
      `INSERT INTO knowledge_sources
         (source_version_id, source_key, source_kind, fingerprint, canonicalization_version, resource_id,
          verification, sensitivity, locator_json, provenance_json, captured_at, created_by, created_at)
       VALUES ('sv_hist_1', 'key-1', 'attachment', 'sha256:fp', 'v1', ?, 'captured', 'normal', '{}', '{}', '2026-10-04T00:00:00.000Z', 'tester', '2026-10-04T00:00:00.000Z')`,
    ).run(created.resource_id);
    assert.deepEqual(
      resourceReferences(box.db, created.resource_id).map((ref) => ref.table),
      ["knowledge_sources"],
    );
    box.db.close();
  });
});

describe("T05 a path outside the root is refused, not resolved", () => {
  it("refuses traversal in every spelling", () => {
    const root = "/tmp/zymail-root";
    for (const attempt of [
      "../escape.txt",
      "a/../../escape.txt",
      "/etc/passwd",
      "..\\escape.txt",
      "./",
      "",
      "a/./b.txt",
    ]) {
      assert.equal(toStoredResourcePath(attempt, { root }), null, attempt);
    }
    assert.equal(toStoredResourcePath("notes/plan.txt", { root }), "notes/plan.txt");
  });

  it("refuses a symlink whose real target is outside the root", () => {
    const box = sandbox();
    const outside = resolve(box.root, "outside.txt");
    writeFileSync(outside, "根目录之外的内容");
    const root = box.fileRoot;
    mkdirSync(join(root, "nested"), { recursive: true });
    symlinkSync(outside, join(root, "nested", "link.txt"));
    assert.equal(resolveExistingResourcePath("nested/link.txt", { root }), null);
    assert.equal(toStoredResourcePath("nested/link.txt", { root }), "nested/link.txt");
    box.db.close();
  });

  it("reports an external resource whose bytes vanished as missing", async () => {
    const box = sandbox();
    const resources = service(box);
    const registered = resources.registerExternal({
      kind: "file",
      media_type: "text/plain",
      relative_path: "notes/plan.txt",
      size_bytes: 5,
    });
    mkdirSync(resolve(box.fileRoot, "notes"), { recursive: true });
    writeFileSync(resolve(box.fileRoot, "notes", "plan.txt"), "计划");
    assert.equal((await resources.inspect(registered.resource_id)).status, "available");

    rmSync(resolve(box.fileRoot, "notes", "plan.txt"));
    const after = await resources.inspect(registered.resource_id);
    assert.equal(after.status, "missing");
    assert.equal(after.available, false, "a vanished file must never read as an empty one");
    box.db.close();
  });

  it("refuses to register an external path that escapes the root", () => {
    const box = sandbox();
    const resources = service(box);
    assert.throws(
      () => resources.registerExternal({ kind: "file", media_type: "text/plain", relative_path: "../escape.txt" }),
      (error) => error.code === "INVALID_RESOURCE_PATH",
    );
    box.db.close();
  });
});

describe("T05 nothing absent is reported as present", () => {
  it("reports an unknown id as absent rather than empty", async () => {
    const box = sandbox();
    const resources = service(box);
    assert.deepEqual(await resources.inspect("rs_nonexistent"), { status: "absent", available: false });
    box.db.close();
  });

  it("reports a resource registered as missing as missing", async () => {
    const box = sandbox();
    const resources = service(box);
    const created = resources.registerMissing({ kind: "attachment", media_type: "application/pdf" });
    const status = await resources.inspect(created.resource_id);
    assert.equal(status.status, "missing");
    assert.equal(status.available, false);
    box.db.close();
  });

  it("reports bytes that no longer match their hash as corrupted, not missing", async () => {
    const box = sandbox();
    const resources = service(box);
    const created = await resources.registerObject({ input: BYTES, kind: "attachment", media_type: "text/plain" });
    const hex = created.object_hash.slice("sha256:".length);
    writeFileSync(resolve(box.objectRoot, "sha256", hex.slice(0, 2), hex.slice(2, 4), hex), "被篡改的内容");
    const status = await resources.inspect(created.resource_id);
    assert.equal(status.status, "corrupted");
    assert.equal(status.available, false);
    box.db.close();
  });

  it("refuses bytes that do not match an expected hash", async () => {
    const box = sandbox();
    const resources = service(box);
    await assert.rejects(
      () => resources.registerObject({
        input: BYTES,
        kind: "attachment",
        media_type: "text/plain",
        expected_hash: `sha256:${"0".repeat(64)}`,
      }),
      (error) => error.code === "OBJECT_HASH_MISMATCH",
    );
    box.db.close();
  });
});

describe("T05 the sweeper only removes what nothing points at", () => {
  async function stageOrphan(box, content, ageMs) {
    const stagedPath = resolve(box.tmpRoot, `object-${randomBytes(16).toString("hex")}.tmp`);
    mkdirSync(box.tmpRoot, { recursive: true });
    writeFileSync(stagedPath, content);
    const when = new Date(Date.now() - ageMs);
    utimesSync(stagedPath, when, when);
    return stagedPath;
  }

  it("removes an object a crash left behind and nobody references", async () => {
    const box = sandbox();
    const resources = service(box);
    const orphan = await stageOrphan(box, Buffer.from("断电留下的字节"), 60_000);
    const result = await resources.sweepUnreferencedStaged({ older_than_ms: 1000 });
    assert.equal(result.swept.length, 1);
    assert.equal(readdirSync(box.tmpRoot).length, 0);
    assert.ok(!readdirSync(box.tmpRoot).includes(orphan.split("/").pop()));
    box.db.close();
  });

  it("keeps a staged object a live resource already claims", async () => {
    const box = sandbox();
    const resources = service(box);
    const content = Buffer.from("已被引用的字节");
    const created = await resources.registerObject({ input: content, kind: "attachment", media_type: "text/plain" });
    const committed = resolve(box.objectRoot, "sha256", created.object_hash.slice(7, 9), created.object_hash.slice(9, 11), created.object_hash.slice(7));
    assert.ok(committed.length > 0);
    await stageOrphan(box, content, 60_000);
    const result = await resources.sweepUnreferencedStaged({ older_than_ms: 1000 });
    assert.deepEqual(result.swept, []);
    box.db.close();
  });

  it("leaves a recent staged object alone until it is old enough to judge", async () => {
    const box = sandbox();
    const resources = service(box);
    await stageOrphan(box, Buffer.from("刚刚暂存的字节"), 0);
    const result = await resources.sweepUnreferencedStaged({ older_than_ms: 3_600_000 });
    assert.deepEqual(result.swept, []);
    assert.equal(readdirSync(box.tmpRoot).length, 1);
    box.db.close();
  });

  it("refuses to discard a path outside the temporary root", async () => {
    const box = sandbox();
    const outside = resolve(box.root, "keep-me.txt");
    writeFileSync(outside, "不该被删");
    await assert.rejects(
      () => box.objects.discardStaged(outside),
      (error) => error.code === "INVALID_OBJECT_PATH",
    );
    box.db.close();
  });

  it("lists nothing when there is no staging directory at all", async () => {
    const box = sandbox();
    assert.deepEqual(await box.objects.listStaged({}), []);
    box.db.close();
  });
});

describe("T05 the status vocabulary is distinguishable", () => {
  it("separates absent, missing, corrupted and available", () => {
    assert.equal(resourceStatus({ row: null }).status, "absent");
    assert.equal(resourceStatus({ row: { storage_class: "missing", availability: "missing" } }).status, "missing");
    assert.equal(
      resourceStatus({ row: { storage_class: "external", availability: "available" }, verified: null, present: false }).status,
      "missing",
      "an external file that is gone is missing, not corrupted -- there is no hash to contradict",
    );
    assert.equal(resourceStatus({ row: { storage_class: "object", availability: "available" }, verified: false }).status, "corrupted");
    assert.equal(resourceStatus({ row: { storage_class: "object", availability: "available" }, verified: true }).status, "available");
    assert.equal(
      resourceStatus({ row: { storage_class: "object", availability: "unverified" }, verified: null }).status,
      "unverified",
    );
  });
});
