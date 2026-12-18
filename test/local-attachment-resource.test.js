import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { hashCanonical } from "../src/workspace/canonical.js";
import { createObjectStore } from "../src/workspace/object-store.js";
import { newPublicId } from "../src/workspace/ids.js";
import { createOperationIdempotencyAdapter } from "../src/workspace/operation-idempotency.js";
import {
  importDisplayName,
  importLocalAttachment,
  importMediaTypeFor,
} from "../src/services/local-attachment-resource.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import {
  cleanupManagedDraftAttachmentStage,
  stageManagedDraftAttachments,
} from "../src/services/mail-draft-attachments.js";
import { createResourceTestDb } from "./helpers/v2-resource-fixtures.js";

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "zy-mail-import-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeStore(dir) {
  return createObjectStore({
    root: join(dir, "objects"),
    tmpRoot: join(dir, "tmp"),
  });
}

function seedFile(dir, name, bytes = "hello attachment") {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

/**
 * These tests are about idempotency, replay, size limits and refusal codes, not
 * about which directories a deployment authorized. The service refuses an
 * import that no root covers, so without the opt-out each of them would fail on
 * the root check before reaching the behaviour it asserts — and the ones
 * asserting a refusal code would end up asserting the wrong refusal. Stating it
 * once here is what keeps each test saying what it means.
 */
function importForTest(options) {
  return importLocalAttachment({ requireImportRoots: false, ...options });
}

function baseInput(overrides = {}) {
  return {
    actor: "agent:compose",
    requestId: newPublicId("req"),
    ...overrides,
  };
}

test("import turns an explicit local file into a draft-referenceable resource", async () => {
  const db = createResourceTestDb();
  withTempDir(async (dir) => {
    const store = makeStore(dir);
    const path = seedFile(dir, "合同 扫描件.pdf", "%PDF-1.7 bytes");
    const result = await importForTest({
      db,
      objectStore: store,
      path,
      ...baseInput(),
    });
    assert.match(result.resource_id, /^rs_[a-z2-7]{26}$/);
    assert.equal(result.filename, "合同 扫描件.pdf");
    assert.equal(result.media_type, "application/pdf");
    assert.equal(result.size, 14);
    assert.match(result.content_hash, /^sha256:[a-f0-9]{64}$/);

    const row = { ...db.prepare(
      "SELECT kind, display_name, storage_class, availability, lifecycle_state FROM workspace_resources WHERE resource_id = ?",
    ).get(result.resource_id) };
    assert.deepEqual(row, {
      kind: "attachment",
      display_name: "合同 扫描件.pdf",
      // V2 spells this 'object'. The old value is what made every attachment
      // silently unavailable on the V2 table.
      storage_class: "object",
      availability: "available",
      lifecycle_state: "active",
    });
  });
});

test("an explicit filename wins over the on-disk basename and is stored as data", () => {
  assert.equal(importDisplayName("季度 报告.docx", "fallback"), "季度 报告.docx");
  assert.equal(importDisplayName("../../etc/passwd", "fallback"), "passwd");
  assert.equal(importDisplayName("a/b/最终版.pdf", "fallback"), "最终版.pdf");
  assert.equal(importDisplayName("..", "fallback"), "fallback");
  assert.equal(importDisplayName("bad\u0000name.txt", "fallback"), "badname.txt");
  assert.equal(importDisplayName("a:b*c?.txt", "fallback"), "a_b_c_.txt");
  assert.equal(importDisplayName("", "fallback"), "fallback");
});

test("media type is declared for known extensions and never guessed for unknown ones", () => {
  assert.equal(importMediaTypeFor("report.pdf"), "application/pdf");
  assert.equal(importMediaTypeFor("IMAGE.JPEG"), "image/jpeg");
  assert.equal(importMediaTypeFor("notes.unknownext"), "application/octet-stream");
  assert.equal(importMediaTypeFor("noextension"), "application/octet-stream");
});

test("the same request id with the same content replays the same resource", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const path = seedFile(dir, "same.txt", "identical bytes");
    const requestId = newPublicId("req");
    const first = await importForTest({ db, objectStore: store, path, requestId, actor: "agent:compose" });
    const second = await importForTest({ db, objectStore: store, path, requestId, actor: "agent:compose" });
    assert.equal(second.resource_id, first.resource_id);
    assert.equal(second.replayed, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 1);
  });
});

test("the same request id with different content is a conflict, not a silent overwrite", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const requestId = newPublicId("req");
    await importForTest({ db, objectStore: store, path: seedFile(dir, "a.txt", "first"), requestId, actor: "agent:compose" });
    await assert.rejects(
      () => importForTest({ db, objectStore: store, path: seedFile(dir, "b.txt", "second"), requestId, actor: "agent:compose" }),
      (error) => error?.code === "IDEMPOTENCY_CONFLICT",
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 1);
  });
});

test("an import already in progress is retryable, unlike every other import failure", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const path = seedFile(dir, "busy.txt", "in flight");
    const requestId = newPublicId("req");
    await importForTest({ db, objectStore: store, path, requestId, actor: "agent:compose" });
    // Rewind the row to what a concurrent second caller observes: running with
    // a live lease. The ledger has no expiry column to fake -- the lease itself
    // is the in-progress marker.
    db.prepare("UPDATE workspace_operations SET status = 'running', lease_token = 'lease_probe', lease_expires_at = ? WHERE request_key = ?")
      .run(new Date(Date.now() + 60_000).toISOString(), requestId);
    await assert.rejects(
      () => importForTest({ db, objectStore: store, path, requestId, actor: "agent:compose" }),
      (error) => {
        assert.equal(error?.code, "ATTACHMENT_IMPORT_IN_PROGRESS");
        // The 18 sibling guards all say retryable; an agent that reads false here gives up on a
        // flow that would have succeeded a moment later.
        assert.equal(error?.retryable, true);
        assert.equal(error?.toPublic("req_probe")?.retryable, true);
        return true;
      },
    );
    // A retryable flag on the wrong errors would teach agents to retry hopeless requests.
    await assert.rejects(
      () => importForTest({ db, objectStore: store, path: join(dir, "absent.txt"), requestId: newPublicId("req"), actor: "agent:compose" }),
      (error) => error?.code === "ATTACHMENT_IMPORT_FILE_NOT_FOUND" && error?.retryable === false,
    );
    await assert.rejects(
      () => importForTest({ db, objectStore: store, path, requestId: newPublicId("req"), actor: "agent:compose", maxBytes: 1 }),
      (error) => error?.code === "ATTACHMENT_IMPORT_TOO_LARGE" && error?.retryable === false,
    );
  });
});

test("identical bytes under a second name is refused, not silently merged", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const path = seedFile(dir, "source.txt", "shared bytes");
    const first = await importForTest({ db, objectStore: store, path, requestId: newPublicId("req"), actor: "agent:compose" });
    await assert.rejects(
      () => importForTest({
        db,
        objectStore: store,
        path,
        filename: "收件人看到的名字.txt",
        requestId: newPublicId("req"),
        actor: "agent:compose",
      }),
      (error) => error?.code === "ATTACHMENT_NAME_CONFLICT"
        && error?.details?.existing_filename === "source.txt"
        && error?.details?.resource_id === first.resource_id,
    );
    // The first import keeps its name: a second name must not silently rename
    // every existing reference to the same bytes.
    assert.equal(db.prepare("SELECT display_name FROM workspace_resources WHERE resource_id = ?").get(first.resource_id).display_name, "source.txt");
  });
});

test("a stricter import of the same file is refused without changing the shared resource", async (t) => {
  const db = createResourceTestDb();
  t.after(() => db.close());
  await withTempDir(async (dir) => {
    const base = { db, objectStore: makeStore(dir), path: seedFile(dir, "same.txt") };
    const normalRequest = baseInput();
    const first = await importForTest({ ...base, ...normalRequest });
    const deduplicated = await importForTest({ ...base, ...baseInput() });
    assert.equal(deduplicated.resource_id, first.resource_id);
    assert.equal(deduplicated.resource_status, "reused");

    const restrictedRequest = { ...baseInput(), sensitivity: "restricted" };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        () => importForTest({ ...base, ...restrictedRequest }),
        (error) => error?.code === "ATTACHMENT_SENSITIVITY_CONFLICT"
          && error?.status === 409 && error?.retryable === false,
      );
    }
    await assert.rejects(
      () => importForTest({ ...base, ...normalRequest, sensitivity: "restricted" }),
      { code: "IDEMPOTENCY_CONFLICT" },
    );
    await assert.rejects(
      () => importForTest({ ...base, ...restrictedRequest, sensitivity: "normal" }),
      { code: "IDEMPOTENCY_CONFLICT" },
    );

    assert.deepEqual(
      db.prepare("SELECT resource_id, sensitivity, version FROM workspace_resources").all().map((row) => ({ ...row })),
      [{ resource_id: first.resource_id, sensitivity: "normal", version: 1 }],
    );
    const operation = db.prepare("SELECT status, effect_state, error_code, response_json FROM workspace_operations WHERE request_key = ?").get(restrictedRequest.requestId);
    assert.deepEqual({ ...operation }, {
      status: "failed",
      effect_state: "none",
      error_code: "ATTACHMENT_SENSITIVITY_CONFLICT",
      response_json: null,
    });
  });
});

test("reusing a stricter resource returns its effective sensitivity in the receipt and ledger", async (t) => {
  const db = createResourceTestDb();
  t.after(() => db.close());
  await withTempDir(async (dir) => {
    const base = { db, objectStore: makeStore(dir), path: seedFile(dir, "confidential.txt") };
    const first = await importForTest({ ...base, ...baseInput({ sensitivity: "confidential" }) });
    const input = { ...base, ...baseInput() };
    const reused = await importForTest(input);
    assert.equal(first.sensitivity, "confidential");
    assert.equal(reused.resource_id, first.resource_id);
    assert.equal(reused.resource_status, "reused");
    assert.equal(reused.sensitivity, "confidential");
    assert.deepEqual(await importForTest(input), { ...reused, replayed: true });
    assert.equal(db.prepare("SELECT sensitivity FROM workspace_resources WHERE resource_id = ?").get(first.resource_id).sensitivity, "sensitive");
    const operation = db.prepare("SELECT response_json FROM workspace_operations WHERE request_key = ?").get(input.requestId);
    assert.equal(JSON.parse(operation.response_json).sensitivity, "confidential");
  });
});

test("replay refuses a legacy success receipt that overstated the resource sensitivity", async (t) => {
  const db = createResourceTestDb();
  t.after(() => db.close());
  await withTempDir(async (dir) => {
    const base = { db, objectStore: makeStore(dir), path: seedFile(dir, "legacy.txt") };
    const first = await importForTest({ ...base, ...baseInput() });
    const legacy = baseInput({ sensitivity: "restricted" });
    const ledger = createOperationIdempotencyAdapter({ db });
    ledger.begin({
      operationId: legacy.requestId,
      operation: "attachment_import",
      requestHash: hashCanonical("local-attachment-import", 1, {
        object_hash: first.content_hash,
        filename: first.filename,
        media_type: first.media_type,
        sensitivity: legacy.sensitivity,
        actor: legacy.actor,
      }),
    });
    ledger.complete(legacy.requestId, {
      response: { ...first, request_id: legacy.requestId, resource_status: "reused", sensitivity: legacy.sensitivity },
      resultId: first.resource_id,
      resultType: "workspace_resource",
    });
    await assert.rejects(() => importForTest({ ...base, ...legacy }), { code: "ATTACHMENT_SENSITIVITY_CONFLICT" });
    assert.equal(db.prepare("SELECT sensitivity FROM workspace_resources WHERE resource_id = ?").get(first.resource_id).sensitivity, "normal");
  });
});

test("a symlink is refused rather than followed", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const target = seedFile(dir, "real.txt", "content");
    const link = join(dir, "link.txt");
    symlinkSync(target, link);
    await assert.rejects(
      () => importForTest({ db, objectStore: store, path: link, requestId: newPublicId("req"), actor: "agent:compose" }),
      (error) => error?.code === "ATTACHMENT_IMPORT_SYMLINK_REFUSED",
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 0);
  });
});

test("a directory, a relative path, and a missing file each fail with their own code", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const subdir = join(dir, "sub");
    mkdirSync(subdir);
    const cases = [
      [subdir, "ATTACHMENT_IMPORT_INPUT_INVALID"],
      ["relative/path.pdf", "ATTACHMENT_IMPORT_INPUT_INVALID"],
      [join(dir, "missing.pdf"), "ATTACHMENT_IMPORT_FILE_NOT_FOUND"],
    ];
    for (const [path, code] of cases) {
      await assert.rejects(
        () => importForTest({ db, objectStore: store, path, requestId: newPublicId("req"), actor: "agent:compose" }),
        (error) => error?.code === code,
        `expected ${code} for ${path}`,
      );
    }
  });
});

test("a file larger than the limit is rejected before anything is stored", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const path = seedFile(dir, "big.bin", "x".repeat(4096));
    await assert.rejects(
      () => importForTest({ db, objectStore: store, path, requestId: newPublicId("req"), actor: "agent:compose", maxBytes: 1024 }),
      (error) => error?.code === "ATTACHMENT_IMPORT_TOO_LARGE" && error?.details?.max_bytes === 1024,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 0);
  });
});

test("no configured root refuses the import instead of defaulting to the whole disk", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const path = seedFile(dir, "anything.txt", "bytes");

    // An absent list and an empty one mean the same thing, so both reach the
    // gate. The absent case is the one that used to slip past it.
    for (const importRoots of [undefined, []]) {
      await assert.rejects(
        () => importLocalAttachment({ db, objectStore: store, path, requestId: newPublicId("req"), actor: "agent:compose", importRoots }),
        (error) => error?.code === "IMPORT_SCOPE_REQUIRED" && error?.status === 403,
      );
    }
    // The message has to name the remedy: a refusal the agent cannot act on
    // costs the same round trip as no refusal at all. The remedy is a config
    // key now — the `--import-root` flag died with the entry that took it, and
    // naming a flag that no longer parses would be a worse answer than silence.
    await assert.rejects(
      () => importLocalAttachment({ db, objectStore: store, path, requestId: newPublicId("req"), actor: "agent:compose" }),
      (error) => /attachments\.import_roots/.test(String(error?.message))
        && /config\.toml/.test(String(error?.message))
        && !/--import-root/.test(String(error?.message)),
    );
    // Refusing after storing the bytes would be a gate that still mails them.
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 0);
  });
});

test("an unscoped import is possible only by opt-out, and says so in its receipt", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    // Distinct bytes on purpose. Identical bytes under two names are refused as
    // a duplicate, which is the right rule and nothing to do with scoping; this
    // case is only about the `import_root_scoped` flag the receipt reports.
    const unscoped = await importLocalAttachment({
      db,
      objectStore: store,
      path: seedFile(dir, "open.txt", "open bytes"),
      requestId: newPublicId("req"),
      actor: "agent:compose",
      requireImportRoots: false,
    });
    assert.equal(unscoped.import_root_scoped, false);
    const scoped = await importLocalAttachment({
      db,
      objectStore: store,
      path: seedFile(dir, "closed.txt", "closed bytes"),
      requestId: newPublicId("req"),
      actor: "agent:compose",
      importRoots: [dir],
    });
    assert.equal(scoped.import_root_scoped, true);
  });
});

test("an import root confines the surface; a file outside it is out of scope", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const allowed = join(dir, "allowed");
    mkdirSync(allowed);
    const outside = seedFile(dir, "outside.txt", "nope");
    const inside = seedFile(allowed, "inside.txt", "yes");

    await assert.rejects(
      () => importLocalAttachment({ db, objectStore: store, path: outside, requestId: newPublicId("req"), actor: "agent:mcp", importRoots: [allowed] }),
      (error) => error?.code === "IMPORT_SCOPE_REQUIRED" && error?.status === 403,
    );
    const ok = await importLocalAttachment({ db, objectStore: store, path: inside, requestId: newPublicId("req"), actor: "agent:mcp", importRoots: [allowed] });
    assert.equal(ok.filename, "inside.txt");
  });
});

test("an import root cannot be escaped through a symlink", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const allowed = join(dir, "allowed");
    mkdirSync(allowed);
    const secret = seedFile(dir, "secret.txt", "secret");
    const link = join(allowed, "escape.txt");
    symlinkSync(secret, link);
    await assert.rejects(
      () => importLocalAttachment({ db, objectStore: store, path: link, requestId: newPublicId("req"), actor: "agent:mcp", importRoots: [allowed] }),
      (error) => ["ATTACHMENT_IMPORT_SYMLINK_REFUSED", "IMPORT_SCOPE_REQUIRED"].includes(error?.code),
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 0);
  });
});

test("a request without a public request id or actor never reaches the filesystem", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const path = seedFile(dir, "x.txt", "x");
    for (const overrides of [{ requestId: "req_short" }, { requestId: undefined }, { requestId: newPublicId("req"), actor: "  " }]) {
      await assert.rejects(
        () => importForTest({ db, objectStore: store, path, ...baseInput(), ...overrides }),
        (error) => error?.code === "ATTACHMENT_IMPORT_INPUT_INVALID",
      );
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 0);
  });
});

test("re-importing the same bytes under a new request id reuses the one resource", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const path = seedFile(dir, "again.txt", "same again");
    const first = await importForTest({ db, objectStore: store, path, requestId: newPublicId("req"), actor: "agent:compose" });
    const second = await importForTest({ db, objectStore: store, path, requestId: newPublicId("req"), actor: "agent:compose" });
    assert.equal(second.resource_id, first.resource_id);
    assert.equal(second.content_hash, first.content_hash);
    assert.equal(second.resource_status, "reused");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 1);
  });
});

test("an imported name, media type and hash reach the draft revision unchanged", async () => {
  const db = createResourceTestDb();
  await withTempDir(async (dir) => {
    const store = makeStore(dir);
    const path = seedFile(dir, "scan.pdf", "%PDF-1.7 body");
    const imported = await importForTest({
      db,
      objectStore: store,
      path,
      filename: "合同 扫描件.pdf",
      requestId: newPublicId("req"),
      actor: "agent:compose",
    });
    const drafts = createMailDraftService({ db });
    const draft = await drafts.createDraft({
      request_id: newPublicId("req"),
      actor: "agent:compose",
      to: ["someone@example.com"],
      subject: "扫描件",
      html_body: "<p>见附件</p>",
      attachments: [imported.resource_id],
    });
    const [attachment] = db.prepare(
      "SELECT resource_id, filename, media_type, size, content_hash FROM mail_draft_revision_attachments WHERE revision_id = ?",
    ).all(draft.revision_id);
    assert.deepEqual({ ...attachment, revision_id: undefined }, {
      resource_id: imported.resource_id,
      revision_id: undefined,
      filename: "合同 扫描件.pdf",
      media_type: "application/pdf",
      size: imported.size,
      content_hash: imported.content_hash,
    });

    // The send path stages exactly the bytes the revision names.
    const stagingRoot = join(dir, "stage");
    const staged = await stageManagedDraftAttachments({
      db,
      objectStore: store,
      attachments: [attachment],
      stagingRoot,
    });
    try {
      assert.equal(staged.attachments[0].filename, "合同 扫描件.pdf");
      assert.equal(staged.attachments[0].mediaType, "application/pdf");
    } finally {
      cleanupManagedDraftAttachmentStage(staged.stageDir, { stagingRoot });
    }
  });
});
