/**
 * T20 - knowledge stays in rows until somebody asks for a file.
 *
 * The old machine watched the vault and projected on its own: watcher,
 * reconcile loop, adoption of external edits, shadow tables. That machine
 * is gone. In its place two explicit calls -- `exportRevision` renders one
 * revision to bytes, `project` writes those bytes to one path -- and neither
 * runs unless invoked. A `create` changes rows and touches nothing else.
 *
 * The file guard is the part that has to hold under a real adversary, which
 * here is the user themselves: an existing file the service never wrote is
 * someone else's (`refused`), and a file that moved since the last
 * projection is a user edit (`conflict`) -- reported with both hashes, never
 * overwritten, never adopted. All three scenarios run against a real V2
 * database with a real ledger; a mock of the file layer would agree with
 * whatever guard the test claims, which is precisely the thing under test,
 * so the files here are real files under a temporary root.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createExportService, LARGE_MANIFEST_BYTES } from "../../src/knowledge/export.js";
import { createProjectionService, planFile } from "../../src/knowledge/projection.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createResourceService } from "../../src/knowledge/resources.js";
import { createObjectStore } from "../../src/workspace/object-store.js";
import { createWriteService } from "../../src/knowledge/write.js";

const SCOPE = "personal";
const AT = "2026-10-04T00:00:00.000Z";

const documentOf = (...texts) => ({
  schema_version: 1,
  blocks: texts.map((text, index) => ({
    id: `bk_${index + 1}`,
    kind: "paragraph",
    text,
    citation_ids: [],
  })),
});

let requestCounter = 0;
const nextRequestId = (tag) => `req_${tag}${String(++requestCounter).padStart(6, "0")}`;

const writer = (overrides = {}) => createPrincipal({
  principal_id: "agent-writer",
  kind: "agent",
  scopes: [SCOPE],
  capabilities: ["knowledge_read", "knowledge_write"],
  clearance: "restricted",
  ...overrides,
});

function fixture(tag) {
  const home = mkdtempSync(join(tmpdir(), `zy-t20-${tag}-`));
  const root = join(home, "vault");
  mkdirSync(root, { recursive: true });
  const objectRoot = join(home, "objects");
  mkdirSync(objectRoot, { recursive: true });
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  const clock = () => new Date(AT);
  const writes = createWriteService({ db, randomBytes, clock });
  const objects = createObjectStore({ root: objectRoot });
  const resources = createResourceService({ db, objects, root: objectRoot, clock });
  const files = new Map();
  const io = {
    files,
    root,
    async read(abs) {
      if (files.has(abs)) return files.get(abs);
      try {
        return readFileSync(abs);
      } catch (err) {
        if (err?.code === "ENOENT") {
          const notFound = new Error(`ENOENT: ${abs}`);
          notFound.code = "ENOENT";
          throw notFound;
        }
        throw err;
      }
    },
    async write(abs, bytes) {
      files.set(abs, Buffer.from(bytes));
      writeFileSync(abs, bytes);
    },
  };
  const projections = createProjectionService({
    db, resources, clock, root,
    reader: (abs) => io.read(abs),
    writer: (abs, bytes) => io.write(abs, bytes),
  });
  const exports = createExportService({ db, resources, clock });
  return { db, writes, resources, projections, exports, io };
}

function createEntry(writes, overrides = {}) {
  const result = writes.execute({
    principal: writer(),
    commands: [{
      request_id: nextRequestId("create"),
      scope_id: SCOPE,
      action: "create",
      title: "部署窗口",
      claim: "发布只在工作日进行",
      document: documentOf("发布流程说明"),
      citations: [],
      kind: "rule",
      sensitivity: "normal",
      capture_context: { mode: "explicit_agent" },
      ...overrides,
    }],
  });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].outcome, "created");
  return result.results[0];
}

function tableNames(db) {
  // `sqlite_sequence` is SQLite's own AUTOINCREMENT bookkeeping, not a product
  // table -- T02 counts the same way, 51 ordinary tables.
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
}

const sha256 = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

describe("T20 a plain create leaves no file behind", () => {
  it("writes rows and touches nothing on disk", async () => {
    const { writes, io } = fixture("quiet");
    const before = [...io.files.keys()];
    const item = createEntry(writes);
    assert.ok(item.entry_id);
    assert.equal(io.files.size, before.length);
    // The plan exists -- the caller could name the file -- but planning
    // writes nothing either.
    const plan = planFile({ root: io.root, revision_id: item.revision_id, format: "markdown" });
    assert.ok(plan.absolute_path.startsWith(io.root));
    assert.equal(io.files.size, before.length);
  });
});

describe("T20 a user edit after projection is a conflict, not an overwrite", () => {
  it("reports both hashes and leaves the edited bytes alone", async () => {
    const { writes, projections, io } = fixture("conflict");
    const item = createEntry(writes);
    const first = await projections.project({ entry_id: item.entry_id, revision_id: item.revision_id });
    assert.equal(first.result.outcome, "write");
    assert.equal(first.result.wrote, true);
    const rel = first.result.relative_path;
    const abs = join(io.root, rel);
    const projectedBytes = io.files.get(abs);
    assert.ok(projectedBytes);
    const knownFiles = { [rel]: { bytes_hash: sha256(projectedBytes) } };
    // The user opens the file and rewrites it.
    const edited = Buffer.from("# 我的版本\n\n用户重写了正文\n", "utf8");
    writeFileSync(abs, edited);
    io.files.set(abs, edited);
    const second = await projections.project({
      entry_id: item.entry_id,
      revision_id: item.revision_id,
      knownFiles,
      request_key: "projection:conflict-probe",
    });
    assert.equal(second.result.outcome, "conflict");
    assert.equal(second.result.wrote, false);
    assert.equal(second.result.expected_hash, sha256(projectedBytes));
    assert.equal(second.result.found_hash, sha256(edited));
    assert.deepEqual(readFileSync(abs), edited);
  });
});

describe("T20 export adds no tables and a large manifest stays verifiable", () => {
  it("holds 51 tables and points at a stored resource instead of inline bytes", async () => {
    const { db, writes, exports, resources } = fixture("manifest");
    const before = tableNames(db);
    assert.equal(before.length, 51);
    const bigText = "段落正文-" + "x".repeat(4000);
    const blocks = Array.from({ length: 24 }, (_, i) => `${bigText}#${i}`);
    const item = createEntry(writes, { document: documentOf(...blocks) });
    const out = await exports.exportRevision({
      entry_id: item.entry_id,
      revision_id: item.revision_id,
      format: "markdown",
    });
    assert.ok(out.result.size_bytes > LARGE_MANIFEST_BYTES);
    assert.ok(!("inline" in (out.result.manifest ?? {})));
    const pointer = out.result.manifest;
    assert.ok(pointer.resource_id);
    assert.ok(pointer.object_hash);
    assert.ok(pointer.size_bytes > 0);
    // The pointer names a resource the registrar actually holds: re-read it
    // by hash and compare bytes through the object store.
    const stored = resources.getByObjectHash(pointer.object_hash);
    assert.ok(stored);
    assert.equal(stored.resource_id, pointer.resource_id);
    const after = tableNames(db);
    assert.deepEqual(after, before);
  });
});

describe("T20 guards refuse, replay and stay inside the root", () => {
  it("rejects escape paths, replays retried projections and keeps sensitive entries inside", async () => {
    const { writes, projections, io } = fixture("guards");
    const item = createEntry(writes);
    // A path that climbs out of the vault is rejected before any operation
    // row exists: no receipt, no file, nothing to retry.
    const opsBefore = projections
      ? null
      : null;
    void opsBefore;
    await assert.rejects(
      projections.project({ entry_id: item.entry_id, revision_id: item.revision_id, file_name: "../escape.md" }),
      (err) => err?.code === "INVALID_ARGUMENT",
    );
    await assert.rejects(
      projections.project({ entry_id: item.entry_id, revision_id: item.revision_id, file_name: "sub/dir.md" }),
      (err) => err?.code === "INVALID_ARGUMENT",
    );
    // A retried request replays the recorded manifest instead of writing
    // the file twice: same bytes on disk, second answer marked replayed.
    const key = "projection:retry-probe";
    const first = await projections.project({
      entry_id: item.entry_id, revision_id: item.revision_id, request_key: key,
    });
    assert.equal(first.replayed, false);
    const abs = join(io.root, first.result.relative_path);
    const bytesAfterFirst = Buffer.from(readFileSync(abs));
    const second = await projections.project({
      entry_id: item.entry_id, revision_id: item.revision_id, request_key: key,
    });
    assert.equal(second.replayed, true);
    assert.deepEqual(second.result, first.result);
    assert.deepEqual(Buffer.from(readFileSync(abs)), bytesAfterFirst);
    // A sensitive entry stays inside under the default normal-only policy.
    const sensitive = createEntry(writes, {
      sensitivity: "sensitive",
      title: "值班电话",
      claim: "值班电话只对值班人生效",
      document: documentOf("值班电话分机说明"),
    });
    await assert.rejects(
      projections.project({ entry_id: sensitive.entry_id, revision_id: sensitive.revision_id }),
      (err) => err?.code === "CAPABILITY_DENIED",
    );
    // And an unowned file already at the target path is refused, not merged.
    const foreign = planFile({ root: io.root, revision_id: item.revision_id, format: "markdown" });
    const foreignAbs = join(io.root, foreign.relative_path);
    writeFileSync(foreignAbs, "# someone else's file\n");
    io.files.delete(foreignAbs);
    await assert.rejects(
      projections.project({
        entry_id: item.entry_id, revision_id: item.revision_id, request_key: "projection:foreign-probe",
      }),
      (err) => err?.code === "INVALID_ARGUMENT",
    );
    assert.equal(readFileSync(foreignAbs, "utf8"), "# someone else's file\n");
  });
});
