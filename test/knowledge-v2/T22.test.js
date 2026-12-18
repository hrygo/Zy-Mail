/**
 * T22 -- the raw export and the 38-table transform.
 *
 * The three failures this task owns are all silent ones: a paragraph that gets
 * re-pointed at the wrong source because ordinals were treated as positions, an
 * accepted candidate that turns into a second live entry, and a fingerprint
 * that moved while the row still says `verified`. Each of them looks like a
 * successful migration from the outside, so every test here runs against a real
 * legacy database built by the product's own migrations, real bytes on disk,
 * and real child processes for the CLI.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { decodeValue, encodeValue, exportSource } from "../../src/migration-v2/export.js";
import { jobKindOf } from "../../src/migration-v2/mappers/operations.js";
import { planMigration } from "../../src/migration-v2/plan.js";
import { transformSource } from "../../src/migration-v2/transform.js";
import {
  FIXTURE_TIME,
  addCandidate,
  addCandidateBatch,
  addEmailSource,
  addEntry,
  addEvidence,
  addJob,
  addMeta,
  addResource,
  addRevision,
  canonicalHashOf,
  createLegacySource,
  emailIdOf,
  linkEvidence,
  putManagedObject,
  withForeignKeysOff,
} from "./fixtures/migration/legacy-source.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const MIGRATE_CLI = resolve(PROJECT_ROOT, "scripts", "knowledge-v2", "migrate.js");
/** A revision whose sources sat at rowids 1, 5 and 9: ordinal gaps are data. */
const STANDARD_ORDINALS = [1, 5, 9];

function readNdjson(path) {
  return readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

async function planFor(ctx) {
  const plan = await planMigration({ source_database: ctx.databasePath, data_root: ctx.dataRoot, work_dir: ctx.workDir });
  assert.equal(plan.ok, true, JSON.stringify(plan.blocking_errors));
  return plan;
}

async function exportFixture(ctx, outputDir = ctx.workDir) {
  const plan = await planFor(ctx);
  const exported = await exportSource({ plan, output_dir: outputDir });
  return { plan, exported };
}

function transformFixture(ctx, { exportDir = ctx.workDir, outputDir = join(ctx.root, "transform"), objectRoot = ctx.objectsRoot } = {}) {
  return transformSource({
    export_dir: exportDir,
    output_dir: outputDir,
    object_root: objectRoot,
    migration_id: "mig_T22",
    scope_id: "personal",
  });
}

/** The stable error code of a rejected promise, or null when it resolved. */
async function errorCodeOf(value) {
  try {
    await value;
    return null;
  } catch (error) {
    return error.code ?? error?.code ?? null;
  }
}

/**
 * The standard fixture: one managed attachment byte-for-byte on disk, one email
 * source version, one evidence excerpt, one rule entry with a revision whose
 * sources are ordinals 1/5/9, and the two candidates that decide the
 * "accepted never duplicates" rule.
 */
function seedStandard(ctx, {
  ordinals = STANDARD_ORDINALS,
  sources = null,
  paragraphs = [
    { kind: "quote", text: "发布只在工作日进行。", source_indexes: [0, 2] },
    { kind: "observation", text: "发布前需通知。", source_indexes: [2] },
  ],
  objectBytes = "t22 managed object bytes",
  sourceCanonicalHash = null,
  evidenceExcerpt = "发布只在工作日进行。",
  withCandidates = true,
} = {}) {
  const object = putManagedObject(ctx, objectBytes);
  addResource(ctx, { resourceId: "rs_1", object, kind: "attachment", size: object.bytes.length });
  addEmailSource(ctx, {
    sourceId: "src_1",
    sourceVersionId: "sv_1",
    resourceId: "rs_1",
    object,
    canonicalHash: sourceCanonicalHash ?? object.canonicalHash,
  });
  addEvidence(ctx, {
    evidenceId: "ev_1",
    sourceId: "src_1",
    sourceVersionId: "sv_1",
    resourceId: "rs_1",
    sourceHash: object.canonicalHash,
    displayExcerpt: evidenceExcerpt,
  });
  addEntry(ctx, { entryId: "ke_1", kind: "rule", status: "active", currentRevisionId: "kr_1" });
  addRevision(ctx, {
    revisionId: "kr_1",
    entryId: "ke_1",
    title: "发布窗口",
    claim: "发布只在工作日进行",
    context: "适用于生产发布",
    factsJson: '{"owner":"ops"}',
    implicationsJson: '["需提前一天通知"]',
    body: "发布只在工作日进行。\n\n发布前需通知。",
    paragraphs,
    sources: sources ?? ordinals.map((ordinal) => ({
      ordinal,
      sourceVersionId: "sv_1",
      fingerprint: object.canonicalHash,
      excerpt: `片段${ordinal}`,
    })),
  });
  linkEvidence(ctx, "kr_1", "ev_1");
  if (withCandidates) {
    addCandidateBatch(ctx, { batchId: "kcb_1", expectedCount: 2, acceptedCount: 1 });
    addCandidate(ctx, {
      candidateId: "kc_acc",
      status: "accepted",
      targetEntryId: "ke_1",
      proposal: { kind: "rule", title: "已接受候选", claim: "发布只在工作日进行" },
    });
    addCandidate(ctx, {
      candidateId: "kc_pen",
      status: "pending_review",
      proposal: { kind: "analysis", title: "待定候选", claim: "待定结论", body_markdown: "候选正文" },
    });
  }
  return object;
}

describe("T22 the raw export keeps the row identity the transform depends on", () => {
  it("streams all 82 audited tables with rowid, source ordinal, sequence and migration history", async () => {
    const ctx = createLegacySource({ label: "export" });
    try {
      seedStandard(ctx, { withCandidates: false });
      const before = statSync(ctx.databasePath).size;
      const { exported } = await exportFixture(ctx);

      assert.equal(exported.manifest.table_count, 82);
      assert.equal(statSync(ctx.databasePath).size, before, "exporting must not rewrite the source database");

      const revisionSources = readNdjson(join(ctx.workDir, "raw", "knowledge_revision_sources.ndjson"));
      assert.deepEqual(revisionSources.map((row) => row._source_ordinal), STANDARD_ORDINALS);
      assert.deepEqual(revisionSources.map((row) => row._source_rowid), STANDARD_ORDINALS);

      const emails = readNdjson(join(ctx.workDir, "raw", "emails.ndjson"));
      assert.equal(emails.length, 1);
      assert.equal(Object.hasOwn(emails[0], "_source_rowid"), true);
      assert.equal(Object.hasOwn(emails[0], "_source_ordinal"), false, "only the ordinal table carries an ordinal");

      const emailsEntry = exported.manifest.tables.find((table) => table.table === "emails");
      assert.equal(emailsEntry.ordinal, false);
      assert.equal(exported.manifest.sequences.find((row) => row.table === "emails").seq >= 1, true);
      assert.equal(exported.manifest.schema_migrations.length, 31);
      assert.match(exported.export_hash, /^sha256:[0-9a-f]{64}$/);

      // BLOBs have an explicit encoding rather than a lossy string cast.
      const blob = Buffer.from([0, 1, 2, 250]);
      assert.deepEqual(decodeValue(encodeValue(blob)), blob);
    } finally {
      ctx.close();
    }
  });

  it("hashes the same source to the same export twice", async () => {
    const ctx = createLegacySource({ label: "export-twice" });
    try {
      seedStandard(ctx, { withCandidates: false });
      const first = await exportFixture(ctx, join(ctx.root, "export-1"));
      const second = await exportFixture(ctx, join(ctx.root, "export-2"));
      assert.equal(first.exported.export_hash, second.exported.export_hash);
    } finally {
      ctx.close();
    }
  });
});

describe("T22 paragraph source_indexes are positions in the ordered source list", () => {
  it("maps positions 0 and 2 onto ordinals 1 and 9 without renumbering the gaps", async () => {
    const ctx = createLegacySource({ label: "ordinals" });
    try {
      const object = seedStandard(ctx);
      await exportFixture(ctx);
      const transformed = await transformFixture(ctx);

      const revisions = readNdjson(join(transformed.target_dir, "knowledge_revisions.ndjson"));
      const revision = revisions.find((row) => row.revision_id === "kr_1");
      assert.ok(revision, "the revision must survive the transform");

      const citations = JSON.parse(revision.citations_json);
      assert.deepEqual(citations.map((citation) => citation.id).sort(), [
        "cite_kr_1_1",
        "cite_kr_1_5",
        "cite_kr_1_9",
        "cite_kr_1_ev_1",
      ]);
      assert.equal(citations.every((citation) => citation.source_version_id === "sv_1"), true);
      assert.equal(JSON.stringify(revision).includes("cite_kr_1_2"), false);
      assert.equal(JSON.stringify(revision).includes("cite_kr_1_10"), false);

      const document = JSON.parse(revision.document_json);
      const byId = new Map(document.blocks.map((block) => [block.id, block]));
      assert.equal(byId.get("bk_kr_1_body_0").text, "发布只在工作日进行。\n\n发布前需通知。");
      assert.deepEqual(byId.get("bk_kr_1_p_0").citation_ids, ["cite_kr_1_1", "cite_kr_1_9"]);
      assert.deepEqual(byId.get("bk_kr_1_p_1").citation_ids, ["cite_kr_1_9"]);
      assert.equal(byId.get("bk_kr_1_p_0").kind, "quote");
      assert.equal(byId.get("bk_kr_1_ctx_0").text, "适用于生产发布");
      assert.equal(byId.get("bk_kr_1_facts_0").text, "owner: ops");
      assert.equal(byId.get("bk_kr_1_impl_0").text, "需提前一天通知");

      const state = JSON.parse(revision.state_json);
      assert.equal(state.origin.legacy_facts_json, '{"owner":"ops"}');
      assert.deepEqual(state.origin.source_ordinals, STANDARD_ORDINALS);
      assert.equal(state.origin.legacy_entry_id, "ke_1");
      assert.equal(state.origin.legacy_revision_id, "kr_1");
      assert.deepEqual(state.origin.legacy_evidence_locators, [{
        evidence_id: "ev_1",
        citation_id: "cite_kr_1_ev_1",
        locator_type: "message_header",
        locator_json: '{"field":"subject"}',
        source_hash: object.canonicalHash,
        sensitivity: "normal",
        availability: "available",
        mappable_selector: false,
      }]);
      assert.deepEqual(state.origin.legacy_excerpt_truncations, []);

      const reconciliation = readNdjson(transformed.reconciliation_path);
      const sourceLines = reconciliation.filter((line) => line.source_table === "knowledge_revision_sources");
      assert.deepEqual(sourceLines.map((line) => line.source_pk.ordinal), STANDARD_ORDINALS);
      assert.equal(sourceLines.every((line) => line.disposition === "imported"), true);

      const keys = reconciliation.map((line) => `${line.source_table}\u0000${JSON.stringify(line.source_pk)}`);
      assert.equal(keys.every((key) => !key.includes("null")), true, "every source row names its primary key");
      assert.equal(new Set(keys).size, keys.length, "no source row may be reconciled twice");

      const sources = readNdjson(join(transformed.target_dir, "knowledge_sources.ndjson"));
      const source = sources.find((row) => row.source_version_id === "sv_1");
      assert.equal(source.verification, "reference_verified");
      assert.equal(source.fingerprint, object.canonicalHash);
      const provenance = JSON.parse(source.provenance_json);
      assert.equal(provenance.legacy_lifecycle_state, "active");
      assert.equal(provenance.legacy_source_version, 1);
      assert.equal(provenance.legacy_source_id, "src_1");
      assert.equal(provenance.legacy_version_no, 1);
    } finally {
      ctx.close();
    }
  });

  it("fits long excerpts and long paragraphs into the contract and records what it cut", async () => {
    const ctx = createLegacySource({ label: "limits" });
    try {
      const longExcerpt = "字".repeat(5000);
      const longParagraph = "长".repeat(40000);
      seedStandard(ctx, {
        withCandidates: false,
        evidenceExcerpt: longExcerpt,
        sources: [{ ordinal: 1, sourceVersionId: "sv_1", excerpt: longExcerpt }],
        paragraphs: [{ kind: "observation", text: longParagraph }],
      });
      await exportFixture(ctx);
      const transformed = await transformFixture(ctx);

      const revision = readNdjson(join(transformed.target_dir, "knowledge_revisions.ndjson"))
        .find((row) => row.revision_id === "kr_1");
      const citations = JSON.parse(revision.citations_json);
      assert.deepEqual(citations.map((citation) => citation.excerpt.length), [4096, 4096]);

      const document = JSON.parse(revision.document_json);
      const parts = document.blocks.filter((block) => block.id.startsWith("bk_kr_1_p_0"));
      assert.deepEqual(parts.map((block) => block.id), ["bk_kr_1_p_0_0", "bk_kr_1_p_0_1"]);
      assert.equal(parts.map((block) => block.text).join(""), longParagraph);
      assert.equal(parts.every((block) => block.text.length <= 32768), true);

      const state = JSON.parse(revision.state_json);
      assert.deepEqual(state.origin.legacy_excerpt_truncations, [
        { citation_id: "cite_kr_1_1", original_length: 5000 },
        { citation_id: "cite_kr_1_ev_1", original_length: 5000 },
      ]);
    } finally {
      ctx.close();
    }
  });

  it("blocks an index that lands outside the ordered list instead of shifting it", async () => {
    const ctx = createLegacySource({ label: "ordinal-gap" });
    try {
      seedStandard(ctx, {
        withCandidates: false,
        paragraphs: [{ kind: "observation", text: "越界引用仍需保留文本。", source_indexes: [3] }],
      });
      await exportFixture(ctx);
      const outputDir = join(ctx.root, "transform");
      assert.equal(await errorCodeOf(transformFixture(ctx, { outputDir })), "ORDINAL_AMBIGUOUS");

      const blockers = readJson(join(outputDir, "blockers.json"));
      const blocker = blockers.blockers.find((entry) => entry.code === "ORDINAL_AMBIGUOUS");
      assert.equal(blocker.details.source_index, 3);
      assert.equal(blocker.details.source_count, 3);
      assert.deepEqual(blocker.details.ordinals, STANDARD_ORDINALS);
      assert.equal(existsSync(join(outputDir, "manifest.json")), false, "a blocked transform must not claim success");

      const revisions = readNdjson(join(outputDir, "target", "knowledge_revisions.ndjson"));
      const document = JSON.parse(revisions.find((row) => row.revision_id === "kr_1").document_json);
      const paragraph = document.blocks.find((block) => block.id === "bk_kr_1_p_0");
      assert.equal(paragraph.text, "越界引用仍需保留文本。");
      assert.deepEqual(paragraph.citation_ids, [], "the text is kept and no citation is invented");
    } finally {
      ctx.close();
    }
  });

  it("re-runs to the same transform hash and the same target bytes", async () => {
    const ctx = createLegacySource({ label: "deterministic" });
    try {
      seedStandard(ctx);
      await exportFixture(ctx);
      const first = await transformFixture(ctx, { outputDir: join(ctx.root, "transform-1") });
      const second = await transformFixture(ctx, { outputDir: join(ctx.root, "transform-2") });
      assert.equal(first.transform_hash, second.transform_hash);
      assert.deepEqual(
        first.manifest.tables.map((table) => [table.table, table.rows, table.sha256]),
        second.manifest.tables.map((table) => [table.table, table.rows, table.sha256]),
      );
    } finally {
      ctx.close();
    }
  });
});

describe("T22 accepted candidates never become a second active entry", () => {
  it("archives an accepted candidate against the entry it produced and keeps undecided ones as drafts", async () => {
    const ctx = createLegacySource({ label: "candidates" });
    try {
      seedStandard(ctx);
      await exportFixture(ctx);
      const transformed = await transformFixture(ctx);

      const entries = readNdjson(join(transformed.target_dir, "knowledge_entries.ndjson"));
      const byId = new Map(entries.map((entry) => [entry.entry_id, entry]));
      assert.equal(byId.size, 2);
      assert.equal(byId.get("ke_1").status, "active");
      assert.equal(byId.get("ke_draft_kc_pen").status, "draft");
      assert.equal(byId.get("ke_draft_kc_pen").current_revision_id, "kr_draft_kc_pen");
      assert.equal(byId.has("ke_draft_kc_acc"), false, "an accepted candidate must not become a second entry");
      assert.equal(entries.filter((entry) => entry.status === "active").length, 1);

      const revisions = readNdjson(join(transformed.target_dir, "knowledge_revisions.ndjson"));
      const revisionIds = revisions.map((revision) => revision.revision_id);
      assert.equal(revisionIds.includes("kr_draft_kc_pen"), true);
      assert.equal(revisionIds.includes("kr_draft_kc_acc"), false);

      const reconciliation = readNdjson(transformed.reconciliation_path);
      const accepted = reconciliation.find((line) => line.source_table === "knowledge_candidates" && line.source_pk.candidate_id === "kc_acc");
      assert.equal(accepted.disposition, "archived");
      assert.deepEqual(accepted.targets, [{ table: "knowledge_entries", id: "ke_1" }]);
      const pending = reconciliation.find((line) => line.source_table === "knowledge_candidates" && line.source_pk.candidate_id === "kc_pen");
      assert.deepEqual(pending.targets, [{ table: "knowledge_entries", id: "ke_draft_kc_pen" }]);
      const batches = reconciliation.filter((line) => line.source_table === "knowledge_candidate_batches");
      assert.equal(batches.length, 1);
      assert.equal(batches[0].disposition, "archived");
    } finally {
      ctx.close();
    }
  });

  it("blocks an accepted candidate whose target entry cannot be found", async () => {
    const ctx = createLegacySource({ label: "candidate-dangling" });
    try {
      seedStandard(ctx, { withCandidates: false });
      addCandidateBatch(ctx, { batchId: "kcb_1", expectedCount: 1, acceptedCount: 1 });
      addCandidate(ctx, {
        candidateId: "kc_orphan",
        status: "accepted",
        targetEntryId: "ke_missing",
        proposal: { kind: "rule", title: "找不到成果", claim: "x" },
      });
      await exportFixture(ctx);
      const outputDir = join(ctx.root, "transform");
      assert.equal(await errorCodeOf(transformFixture(ctx, { outputDir })), "CANDIDATE_TARGET_UNRESOLVED");
      const blockers = readJson(join(outputDir, "blockers.json"));
      assert.equal(blockers.blockers.some((entry) => entry.code === "CANDIDATE_TARGET_UNRESOLVED"), true);
      assert.equal(readNdjson(join(outputDir, "target", "knowledge_entries.ndjson")).length, 1);
    } finally {
      ctx.close();
    }
  });
});

describe("T22 a fingerprint that moved, or a source that is gone, is never verified", () => {
  it("re-hashes the stored bytes: matching verifies, changed does not, missing does not", async () => {
    const matching = createLegacySource({ label: "verify-match" });
    const changed = createLegacySource({ label: "verify-changed" });
    const missing = createLegacySource({ label: "verify-missing" });
    try {
      seedStandard(matching, { withCandidates: false });
      await exportFixture(matching);
      const matched = await transformFixture(matching);
      const matchedSource = readNdjson(join(matched.target_dir, "knowledge_sources.ndjson"))
        .find((row) => row.source_version_id === "sv_1");
      assert.equal(matchedSource.verification, "reference_verified");
      assert.equal(matchedSource.captured_at, FIXTURE_TIME);

      // The row still claims `verified`; the bytes on disk are not the ones it
      // was captured against.
      seedStandard(changed, {
        withCandidates: false,
        sourceCanonicalHash: canonicalHashOf(Buffer.from("the bytes we captured")),
      });
      await exportFixture(changed);
      const changedResult = await transformFixture(changed);
      const changedSource = readNdjson(join(changedResult.target_dir, "knowledge_sources.ndjson"))
        .find((row) => row.source_version_id === "sv_1");
      assert.equal(changedSource.verification, "unverifiable");
      assert.equal(changedSource.captured_at, null);

      // The object the row points at is gone from the store entirely.
      const object = seedStandard(missing, { withCandidates: false });
      rmSync(object.absolutePath);
      await exportFixture(missing);
      const missingResult = await transformFixture(missing);
      const missingSource = readNdjson(join(missingResult.target_dir, "knowledge_sources.ndjson"))
        .find((row) => row.source_version_id === "sv_1");
      assert.equal(missingSource.verification, "missing");
      assert.equal(missingSource.captured_at, null);
      assert.equal(missingSource.verification === "reference_verified", false);
    } finally {
      matching.close();
      changed.close();
      missing.close();
    }
  });

  it("blocks a revision source that points at no source version", async () => {
    const ctx = createLegacySource({ label: "dangling-source" });
    try {
      // The second row points at a source version that was never captured.
      // (`knowledge_revision_sources` is immutable, so it is staged that way
      // rather than updated into that shape.)
      withForeignKeysOff(ctx, () => seedStandard(ctx, {
        withCandidates: false,
        sources: [
          { ordinal: 1, sourceVersionId: "sv_1" },
          { ordinal: 5, sourceVersionId: "sv_gone" },
        ],
      }));
      await exportFixture(ctx);
      const outputDir = join(ctx.root, "transform");
      assert.equal(await errorCodeOf(transformFixture(ctx, { outputDir })), "SOURCE_FINGERPRINT_MISMATCH");
      const blockers = readJson(join(outputDir, "blockers.json"));
      const blocker = blockers.blockers.find((entry) => entry.code === "SOURCE_FINGERPRINT_MISMATCH");
      assert.equal(blocker.details.source_version_id, "sv_gone");
    } finally {
      ctx.close();
    }
  });
});

describe("T22 the enumerated states of the ledger, meta and attachments", () => {
  it("maps every legacy job kind and retires the ones V2 does not resume", async () => {
    const ctx = createLegacySource({ label: "jobs" });
    try {
      seedStandard(ctx, { withCandidates: false });
      addJob(ctx, { jobId: "job_ok", kind: "knowledge_revision", status: "succeeded" });
      addJob(ctx, { jobId: "job_index", kind: "index_build", status: "pending" });
      addJob(ctx, { jobId: "job_shadow", kind: "auto_apply_shadow", status: "retry_wait" });
      addJob(ctx, { jobId: "job_fingerprint", kind: "migration_fingerprint", status: "pending" });
      addJob(ctx, { jobId: "job_unverified", kind: "operational_delivery", status: "sent_unverified" });
      await exportFixture(ctx);
      const transformed = await transformFixture(ctx);

      const operations = readNdjson(join(transformed.target_dir, "workspace_operations.ndjson"));
      const byId = new Map(operations.map((row) => [row.operation_id, row]));
      assert.equal(byId.get("job_ok").status, "succeeded");
      assert.equal(byId.get("job_ok").effect_state, "applied");
      assert.equal(byId.get("job_index").kind, "maintenance");
      assert.equal(byId.get("job_index").status, "cancelled");
      assert.equal(byId.get("job_index").next_run_at, null, "a superseded index job must not be resumable");
      assert.equal(byId.get("job_shadow").status, "cancelled");
      assert.equal(byId.get("job_fingerprint").status, "pending");
      assert.equal(byId.get("job_unverified").status, "needs_action");
      assert.equal(byId.get("job_unverified").effect_state, "unknown");

      // The enumerated mapper refuses a kind the legacy CHECK constraint cannot
      // hold today but a future source might.
      assert.throws(() => jobKindOf("not_a_kind", "test"), (error) => error.code === "UNMAPPED_JOB_KIND");
    } finally {
      ctx.close();
    }
  });

  it("enumerates every real workspace_meta key and blocks one it does not know", async () => {
    const known = createLegacySource({ label: "meta-known" });
    const unknown = createLegacySource({ label: "meta-unknown" });
    try {
      for (const ctx of [known, unknown]) {
        seedStandard(ctx, { withCandidates: false });
        addMeta(ctx, "knowledge_generation", "7");
        addMeta(ctx, "workspace_generation", "3");
        addMeta(ctx, "migration_phase", "release1-slice0");
        addMeta(ctx, "capability.knowledge_auto_apply", "disabled");
      }
      addMeta(unknown, "some_future_key", "1");

      await exportFixture(known);
      const transformedKnown = await transformFixture(known);
      const events = readNdjson(join(transformedKnown.target_dir, "workspace_events.ndjson"));
      const generation = events.find((event) => event.event_id === "evt_meta_knowledge_generation");
      assert.equal(generation.event_type, "generation_migrated");
      assert.equal(JSON.parse(generation.payload_json).value, "7");
      const idMap = readJson(transformedKnown.id_map_path);
      assert.equal(idMap.meta.config.some((entry) => entry.key === "migration_phase"), true);
      assert.equal(idMap.meta.config.some((entry) => entry.key === "capability.knowledge_auto_apply"), true);

      await exportFixture(unknown);
      const outputDir = join(unknown.root, "transform");
      assert.equal(await errorCodeOf(transformFixture(unknown, { outputDir })), "UNMAPPED_SOURCE_VALUE");
      const blockers = readJson(join(outputDir, "blockers.json"));
      const blocker = blockers.blockers.find((entry) => entry.code === "UNMAPPED_SOURCE_VALUE");
      assert.equal(blocker.source, "workspace_meta");
      assert.equal(blocker.id, "some_future_key");
    } finally {
      known.close();
      unknown.close();
    }
  });

  it("renames attachments.source_id to source_version_id and resolves it through the source map", async () => {
    const ctx = createLegacySource({ label: "attachments" });
    try {
      const object = seedStandard(ctx, { withCandidates: false });
      const emailId = emailIdOf(ctx, "<src_1@example.test>");
      const inserted = ctx.db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, source_id, resource_id, object_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(emailId, "1:PART", "contract.pdf", "application/pdf", object.bytes.length, "src_1", "rs_1", object.objectHash, FIXTURE_TIME);
      await exportFixture(ctx);
      const transformed = await transformFixture(ctx);

      const attachments = readNdjson(join(transformed.target_dir, "attachments.ndjson"));
      assert.equal(attachments.length, 1);
      assert.equal(Object.hasOwn(attachments[0], "source_id"), false, "the old column name must not survive");
      assert.equal(attachments[0].source_version_id, "sv_1");
      assert.equal(attachments[0].resource_id, "rs_1");
      assert.equal(attachments[0].id, Number(inserted.lastInsertRowid));
    } finally {
      ctx.close();
    }
  });
});

describe("T22 the export and transform subcommands drive the journal end to end", () => {
  it("advances planned -> backup_verified -> exported -> transformed against a real backup", () => {
    const ctx = createLegacySource({ label: "cli" });
    try {
      seedStandard(ctx);
      const run = (args) => JSON.parse(execFileSync(process.execPath, [MIGRATE_CLI, ...args], { encoding: "utf8" }));
      const plan = run(["plan", "--source", ctx.databasePath, "--work-dir", ctx.workDir, "--data-root", ctx.dataRoot]);
      assert.equal(plan.ok, true);
      const backup = run(["backup", "--plan", join(ctx.workDir, "plan.json"), "--confirm-quiesced"]);
      assert.equal(backup.ok, true);
      const exported = run(["export", "--state", join(ctx.workDir, "migration-state.json")]);
      assert.equal(exported.ok, true);
      assert.equal(exported.phase, "exported");
      assert.equal(exported.table_count, 82);
      const transformed = run(["transform", "--state", join(ctx.workDir, "migration-state.json")]);
      assert.equal(transformed.ok, true);
      assert.equal(transformed.phase, "transformed");

      const state = readJson(join(ctx.workDir, "migration-state.json"));
      assert.equal(state.phase, "transformed");
      assert.equal(state.last_completed_step, "transform");
      assert.equal(state.export_hash, exported.export_hash);
      const manifest = readJson(join(state.transform_dir, "manifest.json"));
      assert.equal(manifest.transform_hash, transformed.transform_hash);
      assert.equal(manifest.export_hash, exported.export_hash);
    } finally {
      ctx.close();
    }
  });
});
