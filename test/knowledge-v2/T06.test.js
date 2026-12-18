/**
 * T06 - one citation, one immutable version.
 *
 * A citation that re-resolves on every read is a citation that changes meaning.
 * The note says "see the approval rule in this mail", the mail is later edited
 * or a second copy turns up in another account, and the note now points at
 * something nobody approved. So a citation names a source version, that row
 * never changes, and a revision written against it keeps pointing at it.
 *
 * The three acceptance cases are the ways that fails. An updated source must not
 * drag an old revision forward with it. A fingerprint that does not match must
 * not produce a snapshot of whatever happens to be there now. And two accounts
 * that happen to share an api_mid must stay two sources.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createSourceService } from "../../src/knowledge/sources.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { createObjectStore } from "../../src/workspace/object-store.js";
import { createResourceService } from "../../src/knowledge/resources.js";
import { createKnowledgeWriter } from "../../src/knowledge/source-capture.js";
import { emailSnapshotPayload } from "../../src/knowledge/source-resolver.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSourceKey,
  canonicalFingerprint,
  resolveLocator,
} from "../../src/knowledge/source-resolver.js";

const ACCOUNT_A = "acct-alpha";
const ACCOUNT_B = "acct-beta";
const API_MID = "fixture-mail-001";

function freshDb() {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  return db;
}

function service(db, { resolveLocal = null, clock = () => new Date("2026-10-04T00:00:00.000Z") } = {}) {
  return createSourceService({ db, resolveLocal, clock, randomBytes });
}

const emailRef = (account = ACCOUNT_A) => ({
  source_kind: "email",
  locator: { account_key: account, api_mid: API_MID },
});

/** A local record whose canonical form is what the fingerprint is computed over. */
function localRecord(subject, extra = {}) {
  return { canonical: { api_mid: API_MID, subject, ...extra }, ...extra };
}

/**
 * A real resource row, so a `captured` version has something to point at.
 * How bytes get registered is T05's subject; what matters here is only that
 * the version names a resource that exists.
 */
function seedResource(db, resourceId = "rs_fixture_001") {
  db.prepare(
    `INSERT INTO workspace_resources
       (resource_id, kind, storage_class, object_hash, object_key, media_type,
        size_bytes, display_name, sensitivity, availability, lifecycle_state,
        created_at, updated_at)
     VALUES (?, 'email', 'object', ?, ?, 'text/plain', 2, 'fixture.eml', 'normal',
        'available', 'active', ?, ?)`,
  ).run(
    resourceId,
    `sha256:${"1".repeat(64)}`,
    `objects/${resourceId}`,
    "2026-10-04T00:00:00.000Z",
    "2026-10-04T00:00:00.000Z",
  );
  return resourceId;
}

describe("T06 an account is part of a source's identity", () => {
  it("gives two accounts the same api_mid two different keys", () => {
    const a = buildSourceKey("email", { account_key: ACCOUNT_A, api_mid: API_MID });
    const b = buildSourceKey("email", { account_key: ACCOUNT_B, api_mid: API_MID });
    assert.notEqual(a, b);
    assert.ok(a.includes(ACCOUNT_A) && b.includes(ACCOUNT_B));
  });

  it("keeps two accounts' identical mails apart in the store", () => {
    const db = freshDb();
    const sources = service(db, { resolveLocal: () => localRecord("同一封邮件") });
    const first = sources.resolveOne(emailRef(ACCOUNT_A), { createdBy: "tester" });
    const second = sources.resolveOne(emailRef(ACCOUNT_B), { createdBy: "tester" });
    assert.notEqual(first.source_version_id, second.source_version_id);
    assert.equal(sources.versionsForSource(buildSourceKey("email", { account_key: ACCOUNT_A, api_mid: API_MID })).length, 1);
    assert.equal(sources.versionsForSource(buildSourceKey("email", { account_key: ACCOUNT_B, api_mid: API_MID })).length, 1);
    db.close();
  });

  it("refuses an email locator with no account rather than defaulting one", () => {
    assert.throws(() => resolveLocator({ source_kind: "email", locator: { api_mid: API_MID } }), (error) => error.code === "SOURCE_LOCATOR_INVALID");
  });

  it("refuses a field that does not belong to the kind", () => {
    assert.throws(
      () => resolveLocator({ source_kind: "file", locator: { account_key: ACCOUNT_A, relative_path: "a.txt", api_mid: API_MID } }),
      (error) => error.code === "SOURCE_LOCATOR_INVALID",
      "a file locator carrying an api_mid is a request aimed at a message",
    );
  });

  it("refuses an unknown kind and an empty locator", () => {
    assert.throws(() => resolveLocator({ source_kind: "webpage", locator: { account_key: ACCOUNT_A } }), (error) => error.code === "SOURCE_KIND_UNSUPPORTED");
    assert.throws(() => resolveLocator({ source_kind: "email", locator: {} }), (error) => error.code === "SOURCE_LOCATOR_INVALID");
    assert.throws(() => resolveLocator(null), (error) => error.code === "SOURCE_KIND_UNSUPPORTED");
  });
});

describe("T06 an updated source leaves old citations where they were", () => {
  it("keeps the old version and adds a new one beside it", () => {
    const db = freshDb();
    let subject = "原始标题";
    // Two writes in the same frozen instant have no order between them, so the
    // history ordering is only asserted where time really differs -- which is
    // also the case this is about: the mail was edited later.
    let moment = new Date("2026-10-04T00:00:00.000Z");
    const sources = service(db, { resolveLocal: () => localRecord(subject), clock: () => moment });
    const first = sources.resolveOne(emailRef(), { createdBy: "tester" });
    const firstRow = sources.get(first.source_version_id);

    subject = "被修改后的标题";
    moment = new Date("2026-10-04T00:05:00.000Z");
    const second = sources.resolveOne(emailRef(), { createdBy: "tester" });
    const secondRow = sources.get(second.source_version_id);

    assert.notEqual(second.source_version_id, first.source_version_id, "changed content is a new version");
    assert.equal(sources.get(first.source_version_id).fingerprint, firstRow.fingerprint, "the old version must not move");
    assert.equal(sources.get(second.source_version_id).fingerprint, secondRow.fingerprint);
    const versions = sources.versionsForSource(buildSourceKey("email", { account_key: ACCOUNT_A, api_mid: API_MID }));
    assert.deepEqual(versions.map((row) => row.source_version_id), [first.source_version_id, second.source_version_id]);
    db.close();
  });

  it("collapses an unchanged source onto the version it already has", () => {
    const db = freshDb();
    const sources = service(db, { resolveLocal: () => localRecord("未改动的标题") });
    const first = sources.resolveOne(emailRef(), { createdBy: "tester" });
    const second = sources.resolveOne(emailRef(), { createdBy: "tester" });
    assert.equal(second.source_version_id, first.source_version_id);
    assert.equal(sources.versionsForSource(buildSourceKey("email", { account_key: ACCOUNT_A, api_mid: API_MID })).length, 1);
    db.close();
  });

  it("keeps historical duplicates rather than deleting one to satisfy a constraint", () => {
    const db = freshDb();
    const sources = service(db, { resolveLocal: () => localRecord("标题") });
    const first = sources.resolveOne(emailRef(), { createdBy: "tester" });
    const sourceKey = buildSourceKey("email", { account_key: ACCOUNT_A, api_mid: API_MID });
    const fingerprint = canonicalFingerprint("email", { api_mid: API_MID, subject: "标题" });
    // A duplicate row as a conversion would have left behind.
    db.prepare(
      `INSERT INTO knowledge_sources
         (source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
          verification, sensitivity, locator_json, provenance_json, created_by, created_at)
       VALUES ('sv_historical_dup', ?, 'email', ?, 1, 'reference_verified', 'normal', '{}', '{}', 'tester', '2026-10-03T00:00:00.000Z')`,
    ).run(sourceKey, fingerprint);
    assert.equal(sources.versionsForSource(sourceKey).length, 2, "history is not garbage");
    assert.ok(sources.get(first.source_version_id));
    assert.ok(sources.get("sv_historical_dup"));
    db.close();
  });
});

describe("T06 a fingerprint that does not match produces no snapshot", () => {
  it("records the version as unverifiable rather than capturing what is there", () => {
    const db = freshDb();
    const sources = service(db, { resolveLocal: () => localRecord("现在的标题") });
    const resolved = sources.resolveOne({
      ...emailRef(),
      expected_fingerprint: `sha256:${"0".repeat(64)}`,
    }, { createdBy: "tester" });
    const row = sources.get(resolved.source_version_id);
    assert.equal(row.verification, "unverifiable");
    assert.equal(row.resource_id, null, "a mismatch must not store the bytes it did not expect");
    assert.equal(row.captured_at, null);
    db.close();
  });

  it("captures when the fingerprint does match", () => {
    const db = freshDb();
    seedResource(db);
    const canonical = { api_mid: API_MID, subject: "标题" };
    const sources = service(db, {
      resolveLocal: () => ({ canonical, resource_id: "rs_fixture_001", captured_at: "2026-10-04T00:00:00.000Z" }),
    });
    const resolved = sources.resolveOne({
      ...emailRef(),
      expected_fingerprint: canonicalFingerprint("email", canonical),
    }, { createdBy: "tester" });
    const row = sources.get(resolved.source_version_id);
    assert.equal(row.verification, "captured");
    assert.equal(row.resource_id, "rs_fixture_001");
    db.close();
  });

  it("never marks a version captured without bytes and a real capture time", () => {
    const db = freshDb();
    const canonical = { api_mid: API_MID, subject: "标题" };
    const sources = service(db, { resolveLocal: () => ({ canonical }) });
    const resolved = sources.resolveOne(emailRef(), { createdBy: "tester" });
    assert.equal(sources.get(resolved.source_version_id).verification, "reference_verified");
    db.close();
  });
});

describe("T06 the four states say only what they can prove", () => {
  it("distinguishes all four without collapsing any of them", () => {
    const canonical = { api_mid: API_MID, subject: "标题" };

    const capturedDb = freshDb();
    seedResource(capturedDb);
    const captured = service(capturedDb, {
      resolveLocal: () => ({ canonical, resource_id: "rs_fixture_001", captured_at: "2026-10-04T00:00:00.000Z" }),
    }).resolveOne(emailRef(), { createdBy: "tester" });

    const verifiedDb = freshDb();
    const verified = service(verifiedDb, { resolveLocal: () => ({ canonical }) })
      .resolveOne(emailRef(), { createdBy: "tester" });

    const unverifiableDb = freshDb();
    const unverifiable = service(unverifiableDb, { resolveLocal: () => ({ canonical }) })
      .resolveOne({ ...emailRef(), expected_fingerprint: `sha256:${"0".repeat(64)}` }, { createdBy: "tester" });

    const missingDb = freshDb();
    const missing = service(missingDb, { resolveLocal: () => null })
      .resolveOne(emailRef(), { createdBy: "tester" });

    assert.equal(captured.verification, "captured");
    assert.equal(verified.verification, "reference_verified");
    assert.equal(unverifiable.verification, "unverifiable");
    assert.equal(missing.verification, "missing");

    const states = [captured, verified, unverifiable, missing].map((row) => row.verification);
    assert.equal(new Set(states).size, 4, "four states, four different answers");
    for (const db of [capturedDb, verifiedDb, unverifiableDb, missingDb]) db.close();
  });

  it("keeps saying missing for a source that does not resolve", () => {
    const db = freshDb();
    const sources = service(db, { resolveLocal: () => null });
    const first = sources.resolveOne(emailRef(), { createdBy: "tester" });
    const second = sources.resolveOne(emailRef(), { createdBy: "tester" });
    assert.equal(second.source_version_id, first.source_version_id);
    const row = sources.get(first.source_version_id);
    assert.equal(row.verification, "missing");
    assert.equal(row.resource_id, null);
    assert.equal(row.captured_at, null);
    db.close();
  });

  it("refuses a user_assertion id that is not a knowledge id", () => {
    assert.throws(
      () => resolveLocator({ source_kind: "user_assertion", locator: { assertion_id: "../etc/passwd" } }),
      (error) => error.code === "SOURCE_LOCATOR_INVALID",
    );
  });

  it("resolves the same assertion onto one version however often it is cited", () => {
    const db = freshDb();
    const sources = service(db);
    const ref = { source_kind: "user_assertion", locator: { assertion_id: "as_fixture_001" } };
    const first = sources.resolveOne(ref, { createdBy: "tester" });
    const second = sources.resolveOne(ref, { createdBy: "tester" });
    assert.equal(second.source_version_id, first.source_version_id);
    assert.equal(sources.get(first.source_version_id).verification, "reference_verified");
    assert.equal(
      sources.versionsForSource(buildSourceKey("user_assertion", { assertion_id: "as_fixture_001" })).length,
      1,
    );
    db.close();
  });
});

describe("T06 a conversion does not invent a capture time", () => {
  it("does not capture a converted resource whose capture time nobody knows", () => {
    const db = freshDb();
    seedResource(db);
    // What a conversion actually has: the object was registered, but nothing
    // recorded when it was first held, so there is no honest capture date.
    const sources = service(db, {
      resolveLocal: () => ({ canonical: { api_mid: API_MID, subject: "标题" }, resource_id: "rs_fixture_001" }),
    });
    const resolved = sources.resolveOne(emailRef(), { createdBy: "tester" });
    const row = sources.get(resolved.source_version_id);
    assert.equal(row.verification, "reference_verified", "bytes without a capture time are not a capture");
    assert.equal(row.captured_at, null);
    assert.equal(row.resource_id, null, "unproven bytes stay unlinked rather than cited as verified");
    db.close();
  });

  it("leaves captured_at empty rather than writing the conversion's date", () => {
    const db = freshDb();
    const sources = service(db, { resolveLocal: () => ({ canonical: { api_mid: API_MID, subject: "标题" } }) });
    const resolved = sources.resolveOne(emailRef(), { createdBy: "tester" });
    const row = sources.get(resolved.source_version_id);
    assert.equal(row.verification, "reference_verified");
    assert.equal(row.captured_at, null, "an unknown capture time stays unknown");
    assert.equal(row.created_at, "2026-10-04T00:00:00.000Z", "the row still records when it was written");
    db.close();
  });

  it("holds the rule in the schema, not only in the service", () => {
    const db = freshDb();
    seedResource(db);
    assert.throws(
      () => db.prepare(
        `INSERT INTO knowledge_sources
           (source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
            resource_id, verification, sensitivity, locator_json, provenance_json,
            captured_at, created_by, created_at)
         VALUES ('sv_no_capture_time', 'email acct', 'email', 'sha256:x', 1,
            'rs_fixture_001', 'captured', 'normal', '{}', '{}', NULL,
            'tester', '2026-10-04T00:00:00.000Z')`,
      ).run(),
      /constraint/i,
      "a captured version without a capture time must not be storable",
    );
    db.close();
  });
});

describe("T06 a derived source keeps the parent it was derived from", () => {
  /** Two real parent versions to derive from. */
  function withParents(db) {
    const sources = service(db, { resolveLocal: () => ({ canonical: { api_mid: API_MID, subject: "原始" } }) });
    const first = sources.resolveOne(emailRef(), { createdBy: "tester" });
    const second = service(db, { resolveLocal: () => ({ canonical: { api_mid: API_MID, subject: "另一封" } }) })
      .resolveOne(emailRef(ACCOUNT_B), { createdBy: "tester" });
    return { sources, first, second };
  }

  const derivedRef = (parentId) => ({
    source_kind: "derived",
    locator: { parent_source_version_id: parentId },
  });

  it("records the parent and reuses the derived version when nothing changed", () => {
    const db = freshDb();
    const { sources, first } = withParents(db);
    const derived = sources.resolveOne(derivedRef(first.source_version_id), { createdBy: "tester" });
    const again = sources.resolveOne(derivedRef(first.source_version_id), { createdBy: "tester" });
    assert.equal(again.source_version_id, derived.source_version_id);
    const row = sources.get(derived.source_version_id);
    assert.equal(row.parent_source_version_id, first.source_version_id);
    assert.equal(row.source_kind, "derived");
    assert.equal(row.verification, "reference_verified");
    db.close();
  });

  it("keys a derived source by its parent, so two parents are two sources", () => {
    const db = freshDb();
    const { sources, first, second } = withParents(db);
    const fromFirst = sources.resolveOne(derivedRef(first.source_version_id), { createdBy: "tester" });
    const fromSecond = sources.resolveOne(derivedRef(second.source_version_id), { createdBy: "tester" });
    assert.notEqual(fromFirst.source_version_id, fromSecond.source_version_id);
    assert.equal(
      sources.versionsForSource(buildSourceKey("derived", { parent_source_version_id: first.source_version_id })).length,
      1,
    );
    db.close();
  });

  it("refuses a derived source whose parent version does not exist", () => {
    const db = freshDb();
    const sources = service(db);
    assert.throws(
      () => sources.resolveOne(derivedRef("sv_never_created"), { createdBy: "tester" }),
      (error) => error.code === "SOURCE_NOT_AVAILABLE",
      "a derivation cannot cite a parent that was never captured",
    );
    db.close();
  });
});

describe("T06 one write resolves its whole citation list at once", () => {
  it("returns each reference paired with the version it resolved to", () => {
    const db = freshDb();
    const sources = service(db, { resolveLocal: (resolved) => ({ canonical: { account: resolved.locator.account_key } }) });
    const resolved = sources.resolveAll([emailRef(ACCOUNT_A), emailRef(ACCOUNT_B)], { createdBy: "tester" });
    assert.equal(resolved.length, 2);
    assert.equal(resolved[0].source_ref.locator.account_key, ACCOUNT_A);
    assert.equal(resolved[1].source_ref.locator.account_key, ACCOUNT_B);
    assert.notEqual(resolved[0].resolved.source_version_id, resolved[1].resolved.source_version_id);
    db.close();
  });

  it("collapses a reference repeated inside one list to a single version", () => {
    const db = freshDb();
    const sources = service(db, { resolveLocal: () => ({ canonical: { api_mid: API_MID, subject: "标题" } }) });
    const resolved = sources.resolveAll([emailRef(), emailRef(), emailRef()], { createdBy: "tester" });
    const ids = new Set(resolved.map((entry) => entry.resolved.source_version_id));
    assert.equal(ids.size, 1, "one source cited three times is still one version");
    assert.equal(
      sources.versionsForSource(buildSourceKey("email", { account_key: ACCOUNT_A, api_mid: API_MID })).length,
      1,
    );
    db.close();
  });

  it("runs inside the caller's transaction, so a failed write leaves no versions", () => {
    const db = freshDb();
    const sources = service(db, { resolveLocal: () => ({ canonical: { api_mid: API_MID, subject: "标题" } }) });
    db.exec("BEGIN");
    sources.resolveAll([emailRef(), emailRef(ACCOUNT_B)], { createdBy: "tester" });
    assert.equal(sources.versionsForSource(buildSourceKey("email", { account_key: ACCOUNT_A, api_mid: API_MID })).length, 1);
    db.exec("ROLLBACK");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS total FROM knowledge_sources").get().total,
      0,
      "a rolled back write leaves no source version behind",
    );
    db.close();
  });

  it("treats an absent reference list as nothing to resolve", () => {
    const db = freshDb();
    const sources = service(db);
    assert.deepEqual(sources.resolveAll(undefined, { createdBy: "tester" }), []);
    assert.deepEqual(sources.resolveAll([], { createdBy: "tester" }), []);
    db.close();
  });
});

/**
 * The seam the write path needs in order to cite a captured source.
 *
 * Capturing bytes into the object store is asynchronous, and the write
 * transaction is synchronous -- `node:sqlite` cannot be awaited mid-transaction
 * without giving up atomicity. So the capture happens before the transaction and
 * arrives inside it as a lookup, supplied per call rather than baked into the
 * service at construction.
 *
 * Both halves of that matter. With a capture, the citation pins a `captured`
 * version that names a resource and a real capture time. Without one it pins a
 * `missing` version -- not `reference_verified`, which would be a claim that
 * something was checked when nothing was.
 */
describe("T06 a capture supplied for one write reaches the citation", () => {
  const writer = () => ({
    principal_id: "agent-writer",
    kind: "agent",
    scopes: [ACCOUNT_A],
    capabilities: ["knowledge_read", "knowledge_write"],
    clearance: "restricted",
  });

  const command = (overrides = {}) => ({
    request_id: "req_t06_capture_0001",
    scope_id: ACCOUNT_A,
    action: "create",
    title: "部署窗口",
    claim: "发布只在工作日进行",
    document: {
      schema_version: 1,
      blocks: [{ id: "bk_1", kind: "paragraph", text: "发布流程说明", citation_ids: ["ct_1"] }],
    },
    citations: [{ id: "ct_1", excerpt: "批准规则原文", source_ref: emailRef() }],
    kind: "rule",
    sensitivity: "normal",
    capture_context: { mode: "explicit_agent" },
    ...overrides,
  });

  // Citations live in the revision that carries them, not in a table of their
  // own; the version they name is what carries the verification state.
  const verificationOf = (db, entryId) => {
    const revision = db.prepare(
      `SELECT r.citations_json
         FROM knowledge_entries AS e
         JOIN knowledge_revisions AS r ON r.revision_id = e.current_revision_id
        WHERE e.entry_id = ?`,
    ).get(entryId);
    const [citation] = JSON.parse(revision.citations_json);
    return db.prepare(
      "SELECT verification, resource_id, captured_at FROM knowledge_sources WHERE source_version_id = ?",
    ).get(citation.source_version_id);
  };

  it("pins a captured version when the caller supplies the capture", () => {
    const db = freshDb();
    const resourceId = seedResource(db);
    const canonical = { api_mid: API_MID, subject: "Runtime snapshot subject" };
    const writes = createWriteService({ db, randomBytes, clock: () => new Date("2026-10-04T00:00:00.000Z") });

    const item = writes.execute({
      principal: writer(),
      commands: [command()],
      resolveLocal: () => ({
        canonical,
        resource_id: resourceId,
        captured_at: "2026-10-04T00:00:00.000Z",
      }),
    }).results[0];

    assert.equal(item.outcome, "created", item.error?.message);
    const stored = verificationOf(db, item.entry_id);
    assert.equal(stored.verification, "captured");
    assert.equal(stored.resource_id, resourceId);
    assert.equal(stored.captured_at, "2026-10-04T00:00:00.000Z");
    db.close();
  });

  it("says missing when no capture is supplied, rather than claiming it verified", () => {
    const db = freshDb();
    const writes = createWriteService({ db, randomBytes, clock: () => new Date("2026-10-04T00:00:00.000Z") });

    const item = writes.execute({ principal: writer(), commands: [command()] }).results[0];

    assert.equal(item.outcome, "created", item.error?.message);
    const stored = verificationOf(db, item.entry_id);
    assert.equal(stored.verification, "missing");
    assert.equal(stored.resource_id, null);
    assert.equal(stored.captured_at, null);
    db.close();
  });

  it("keeps a per-call capture from leaking into the next write", () => {
    const db = freshDb();
    const writes = createWriteService({ db, randomBytes, clock: () => new Date("2026-10-04T00:00:00.000Z") });
    const capture = {
      canonical: { api_mid: API_MID, subject: "Runtime snapshot subject" },
      resource_id: seedResource(db),
      captured_at: "2026-10-04T00:00:00.000Z",
    };

    const first = writes.execute({
      principal: writer(),
      commands: [command({ request_id: "req_t06_capture_0002" })],
      resolveLocal: () => capture,
    }).results[0];
    const second = writes.execute({
      principal: writer(),
      commands: [command({ request_id: "req_t06_capture_0003" })],
    }).results[0];

    assert.equal(verificationOf(db, first.entry_id).verification, "captured");
    // Same citation, same service, no capture this time. If the override leaked
    // into the service, this would report bytes that were never supplied.
    assert.equal(verificationOf(db, second.entry_id).verification, "missing");
    db.close();
  });
});

/**
 * The bridge, against a real catalog and a real object store.
 *
 * The test that matters is the first one. It computes the expected fingerprint
 * independently -- from the same snapshot definition the bridge uses, reached
 * through a different path -- and hands it to the write as
 * `expected_fingerprint`. If the bridge fingerprinted anything other than those
 * exact bytes, the citation would come back `unverifiable`. Coming back
 * `captured` is the proof that what was written into the object store and what
 * the citation claims to have read are the same thing.
 */
describe("T06 the capture bridge resolves a real local mail", () => {
  const NAMESPACE = "acct-alpha";

  function world() {
    const root = mkdtempSync(join(tmpdir(), "zy-knowledge-capture-"));
    const db = freshDb();
    const objectStore = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
    // The V2 resource service, on `workspace_resources` -- one of the seven
    // tables. The retired workspace catalog cannot be used here: the 51-table
    // baseline carries none of the `workspace_sources` / `workspace_meta` tables
    // it reads.
    const resources = createResourceService({ db, objects: objectStore, root: join(root, "files") });
    db.prepare(
      `INSERT INTO emails
         (id, api_mid, subject, from_addr, to_addr, cc_addr, date, text_body,
          html_body, to_list, cc_list, direction, local_read_override)
       VALUES (1, ?, ?, ?, ?, '', ?, ?, NULL, '[]', '[]', 'inbound', 0)`,
    ).run(API_MID, "Runtime snapshot subject", "sender@example.test", "me@example.test",
      "2026-10-04T09:00:00+08:00", "The body a human approved.");
    const writeService = createWriteService({
      db, randomBytes, clock: () => new Date("2026-10-04T00:00:00.000Z"),
    });
    const writer = createKnowledgeWriter({
      db, resources, writeService, accountNamespace: NAMESPACE,
    });
    return { db, resources, writer, close: () => db.close() };
  }

  const ref = (overrides = {}) => ({
    source_kind: "email",
    locator: { account_key: NAMESPACE, api_mid: API_MID },
    ...overrides,
  });

  const citing = (overrides = {}) => ({
    request_id: "req_t06_bridge_0001",
    scope_id: NAMESPACE,
    action: "create",
    title: "部署窗口",
    claim: "发布只在工作日进行",
    document: {
      schema_version: 1,
      blocks: [{ id: "bk_1", kind: "paragraph", text: "发布流程说明", citation_ids: ["ct_1"] }],
    },
    citations: [{ id: "ct_1", excerpt: "批准规则原文", source_ref: ref() }],
    kind: "rule",
    sensitivity: "normal",
    capture_context: { mode: "explicit_agent" },
    ...overrides,
  });

  const storedSource = (db, entryId) => {
    const revision = db.prepare(
      `SELECT r.citations_json FROM knowledge_entries AS e
         JOIN knowledge_revisions AS r ON r.revision_id = e.current_revision_id
        WHERE e.entry_id = ?`,
    ).get(entryId);
    const [citation] = JSON.parse(revision.citations_json);
    return db.prepare(
      "SELECT source_version_id, verification, resource_id, captured_at FROM knowledge_sources WHERE source_version_id = ?",
    ).get(citation.source_version_id);
  };

  const principal = () => ({
    principal_id: "agent-writer",
    kind: "agent",
    scopes: [NAMESPACE],
    capabilities: ["knowledge_read", "knowledge_write"],
    clearance: "restricted",
  });

  it("captures the mail and fingerprints exactly the bytes it stored", async () => {
    const { db, writer, close } = world();
    // Independent of the bridge: read the row, build the snapshot, fingerprint it.
    const row = db.prepare("SELECT * FROM emails WHERE api_mid = ?").get(API_MID);
    const expected = canonicalFingerprint("email", emailSnapshotPayload(row).snapshot);

    const receipt = await writer.execute({
      principal: principal(),
      commands: [citing({
        citations: [{ id: "ct_1", excerpt: "批准规则原文", source_ref: ref({ expected_fingerprint: expected }) }],
      })],
    });

    assert.equal(receipt.results[0].outcome, "created", JSON.stringify(receipt.results[0].error));
    const stored = storedSource(db, receipt.results[0].entry_id);
    assert.equal(stored.verification, "captured");
    assert.ok(stored.resource_id, "a captured version must name the resource holding the bytes");
    assert.ok(stored.captured_at, "a captured version must carry a real capture time");

    // And the bytes really are in the store, not merely referenced.
    const resource = db.prepare(
      "SELECT object_hash, size_bytes, media_type FROM workspace_resources WHERE resource_id = ?",
    ).get(stored.resource_id);
    assert.ok(resource.object_hash.startsWith("sha256:"));
    assert.ok(resource.size_bytes > 0);
    assert.equal(resource.media_type, "application/vnd.zymail.email-snapshot+json");
    close();
  });

  it("says missing for a mail this installation does not hold", async () => {
    const { db, writer, close } = world();
    const receipt = await writer.execute({
      principal: principal(),
      commands: [citing({
        request_id: "req_t06_bridge_0002",
        citations: [{ id: "ct_1", excerpt: "x", source_ref: ref({ locator: { account_key: NAMESPACE, api_mid: "no-such-mail" } }) }],
      })],
    });
    assert.equal(receipt.results[0].outcome, "created");
    const stored = storedSource(db, receipt.results[0].entry_id);
    assert.equal(stored.verification, "missing");
    assert.equal(stored.resource_id, null);
    close();
  });

  it("never answers one account with another account's bytes", async () => {
    const { db, writer, close } = world();
    const receipt = await writer.execute({
      principal: principal(),
      commands: [citing({
        request_id: "req_t06_bridge_0003",
        // Same api_mid, a namespace we do not own. The bytes exist locally, and
        // handing them over would file one account's mail under another's name.
        citations: [{ id: "ct_1", excerpt: "x", source_ref: ref({ locator: { account_key: "acct-beta", api_mid: API_MID } }) }],
      })],
    });
    assert.equal(receipt.results[0].outcome, "created");
    const stored = storedSource(db, receipt.results[0].entry_id);
    assert.equal(stored.verification, "missing");
    assert.equal(stored.resource_id, null);
    close();
  });

  it("does not forge a snapshot when the fingerprint does not match", async () => {
    const { db, writer, close } = world();
    const receipt = await writer.execute({
      principal: principal(),
      commands: [citing({
        request_id: "req_t06_bridge_0004",
        citations: [{ id: "ct_1", excerpt: "x", source_ref: ref({ expected_fingerprint: "sha256:" + "0".repeat(64) }) }],
      })],
    });
    assert.equal(receipt.results[0].outcome, "created");
    const stored = storedSource(db, receipt.results[0].entry_id);
    assert.equal(stored.verification, "unverifiable");
    assert.equal(stored.resource_id, null);
    close();
  });

  it("leaves the citation missing when the mail has no body to capture, without failing the write", async () => {
    const { db, writer, close } = world();
    // A mail that arrived with neither text nor HTML body. Capturing it is
    // impossible, and the honest outcome is a citation that says so -- not a
    // failed write, and certainly not a stored snapshot of nothing.
    db.prepare(
      `INSERT INTO emails
         (id, api_mid, subject, from_addr, to_addr, cc_addr, date, text_body,
          html_body, to_list, cc_list, direction, local_read_override)
       VALUES (2, ?, ?, ?, ?, '', ?, NULL, NULL, '[]', '[]', 'inbound', 0)`,
    ).run("bodyless-001", "Bodyless", "s@example.test", "m@example.test", "2026-10-04T09:00:00+08:00");

    const receipt = await writer.execute({
      principal: principal(),
      commands: [citing({
        request_id: "req_t06_bridge_0009",
        citations: [{ id: "ct_1", excerpt: "x", source_ref: ref({ locator: { account_key: NAMESPACE, api_mid: "bodyless-001" } }) }],
      })],
    });

    assert.equal(receipt.results[0].outcome, "created", JSON.stringify(receipt.results[0].error));
    const stored = storedSource(db, receipt.results[0].entry_id);
    assert.equal(stored.verification, "missing");
    assert.equal(stored.resource_id, null);
    close();
  });

  it("captures nothing, rather than failing to start, when the account namespace is unknown", async () => {
    const root = mkdtempSync(join(tmpdir(), "zy-knowledge-capture-"));
    const db = freshDb();
    db.prepare(
      `INSERT INTO emails
         (id, api_mid, subject, from_addr, to_addr, cc_addr, date, text_body,
          html_body, to_list, cc_list, direction, local_read_override)
       VALUES (1, ?, ?, ?, ?, '', ?, ?, NULL, '[]', '[]', 'inbound', 0)`,
    ).run(API_MID, "S", "s@example.test", "m@example.test", "2026-10-04T09:00:00+08:00", "body");
    const objects = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
    const writer = createKnowledgeWriter({
      db,
      resources: createResourceService({ db, objects, root: join(root, "files") }),
      writeService: createWriteService({ db, randomBytes }),
      accountNamespace: "",
    });

    const receipt = await writer.execute({ principal: principal(), commands: [citing()] });

    // The write still works. It simply cannot claim the mail, and says so.
    assert.equal(receipt.results[0].outcome, "created", JSON.stringify(receipt.results[0].error));
    assert.equal(storedSource(db, receipt.results[0].entry_id).verification, "missing");
    const prepared = await writer.prepare([citing()]);
    assert.equal(prepared.account_namespace, null, "an unknown namespace is stated, not invented");
    db.close();
  });

  it("captures once when two commands in a batch cite the same mail", async () => {
    const { db, writer, close } = world();
    const receipt = await writer.execute({
      principal: principal(),
      commands: [
        citing({ request_id: "req_t06_bridge_0005", title: "第一条" }),
        citing({ request_id: "req_t06_bridge_0006", title: "第二条" }),
      ],
    });
    for (const result of receipt.results) {
      assert.equal(result.outcome, "created", JSON.stringify(result.error));
      assert.equal(storedSource(db, result.entry_id).verification, "captured");
    }
    // One logical source, one captured resource -- not two competing versions.
    const resources = db.prepare(
      "SELECT COUNT(*) AS n FROM workspace_resources WHERE kind = 'email'",
    ).get();
    assert.equal(resources.n, 1);
    close();
  });

  it("raises the capture to the most restrictive sensitivity any command asked for", async () => {
    const { db, writer, close } = world();
    const receipt = await writer.execute({
      principal: principal(),
      commands: [
        citing({ request_id: "req_t06_bridge_0007", title: "普通" }),
        citing({ request_id: "req_t06_bridge_0008", title: "受限", sensitivity: "restricted" }),
      ],
    });
    for (const result of receipt.results) assert.equal(result.outcome, "created");
    const resource = db.prepare("SELECT sensitivity FROM workspace_resources WHERE kind = 'email'").get();
    assert.equal(resource.sensitivity, "restricted");
    close();
  });
});
