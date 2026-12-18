/**
 * T24 -- the reconciliation and the no-side-effect rehearsal.
 *
 * The failures this task owns are the ones that survive every earlier check: a
 * staging file that is internally consistent and still wrong. A source row was
 * deleted after the load, a revision was not carried over, a retained core
 * table was edited, an entry points at a revision that is not there -- the
 * import's own manifest agrees with all of them because the import was not what
 * changed. So the assertions here tamper with the database and expect the
 * verifier to notice, and then expect the rehearsal to exercise the real
 * services on a copy without reaching for the network.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { exportSource } from "../../src/migration-v2/export.js";
import { importSource } from "../../src/migration-v2/import.js";
import { buildKnowledgeIndex } from "../../src/migration-v2/index.js";
import { planMigration } from "../../src/migration-v2/plan.js";
import { rehearseMigration, REHEARSAL_JOURNEYS, REHEARSAL_REPORT_FILE } from "../../src/migration-v2/rehearse.js";
import { transformSource } from "../../src/migration-v2/transform.js";
import { MIGRATION_REPORT_FILE, verifyMigration } from "../../src/migration-v2/verify.js";
import {
  FIXTURE_TIME,
  addCandidate,
  addCandidateBatch,
  addEmailSource,
  addEntry,
  addEvidence,
  addJob,
  addResource,
  addRevision,
  createLegacySource,
  emailIdOf,
  linkEvidence,
  putManagedObject,
} from "./fixtures/migration/legacy-source.js";

const STANDARD_ORDINALS = [1, 5, 9];
const MIGRATION_ID = "mig_T24";

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function sha256File(path) {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

function openStaging(path, { readonly = false } = {}) {
  return createDatabase(path, { readonly });
}

function checkOf(report, id) {
  return report.checks.find((check) => check.id === id) ?? null;
}

async function chain(ctx) {
  const plan = await planMigration({ source_database: ctx.databasePath, data_root: ctx.dataRoot, work_dir: ctx.workDir });
  assert.equal(plan.ok, true, JSON.stringify(plan.blocking_errors));
  const exported = await exportSource({ plan, output_dir: ctx.workDir });
  const transformDir = join(ctx.root, "transform");
  const transformed = await transformSource({
    export_dir: ctx.workDir,
    output_dir: transformDir,
    object_root: ctx.objectsRoot,
    migration_id: MIGRATION_ID,
    scope_id: "personal",
  });
  const importDir = join(ctx.root, "import");
  const imported = await importSource({
    export_dir: ctx.workDir,
    transform_dir: transformDir,
    output_dir: importDir,
    migration_id: MIGRATION_ID,
  });
  const db = openStaging(imported.staging_path);
  try {
    buildKnowledgeIndex({ db });
  } finally {
    db.close();
  }
  return {
    plan,
    exported,
    transformed,
    imported,
    exportDir: ctx.workDir,
    transformDir,
    importDir,
    stagingPath: imported.staging_path,
  };
}

function verifyArgs(built, overrides = {}) {
  return {
    staging_path: built.stagingPath,
    import_dir: built.importDir,
    transform_dir: built.transformDir,
    export_dir: built.exportDir,
    object_root: overrides.object_root ?? null,
    migration_id: MIGRATION_ID,
    ...overrides,
  };
}

/**
 * The standard source: one managed object, one email source with an evidence
 * excerpt, one active entry, and optionally the ledger shapes the later checks
 * care about.
 */
function seedStandard(ctx, {
  withAttachment = false,
  withContext = false,
  withDelivery = false,
  withLegacyIndex = false,
  withIndexJob = false,
} = {}) {
  const object = putManagedObject(ctx, "t24 managed object bytes");
  addResource(ctx, { resourceId: "rs_1", object, kind: "attachment", size: object.bytes.length });
  addEmailSource(ctx, {
    sourceId: "src_1",
    sourceVersionId: "sv_1",
    resourceId: "rs_1",
    object,
    canonicalHash: object.canonicalHash,
  });
  addEvidence(ctx, {
    evidenceId: "ev_1",
    sourceId: "src_1",
    sourceVersionId: "sv_1",
    resourceId: "rs_1",
    sourceHash: object.canonicalHash,
    displayExcerpt: "发布只在工作日进行。",
  });
  addEntry(ctx, { entryId: "ke_1", kind: "rule", status: "active", currentRevisionId: "kr_1" });
  addRevision(ctx, {
    revisionId: "kr_1",
    entryId: "ke_1",
    revisionNo: 1,
    title: "发布窗口",
    claim: "发布只在工作日进行",
    context: "适用于生产发布",
    factsJson: '{"owner":"ops"}',
    implicationsJson: '["需提前一天通知"]',
    body: "发布只在工作日进行。\n\n发布前需通知。",
    paragraphs: [{ kind: "observation", text: "发布前需通知。", source_indexes: [2] }],
    sources: STANDARD_ORDINALS.map((ordinal) => ({
      ordinal,
      sourceVersionId: "sv_1",
      fingerprint: object.canonicalHash,
      excerpt: `片段${ordinal}`,
    })),
  });
  linkEvidence(ctx, "kr_1", "ev_1");
  if (withAttachment) {
    const emailId = emailIdOf(ctx, "<src_1@example.test>");
    ctx.db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, source_id, resource_id, object_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(emailId, "1:PART", "contract.pdf", "application/pdf", object.bytes.length, "src_1", "rs_1", object.objectHash, FIXTURE_TIME);
  }
  if (withContext) {
    ctx.db.prepare("INSERT INTO office_contexts (context_id, version, kind, title, summary, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run("ctx_1", 1, "project", "发布流程", "", "active", FIXTURE_TIME, FIXTURE_TIME);
    ctx.db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?,?,?)")
      .run("ctx_1", "ke_1", FIXTURE_TIME);
  }
  if (withLegacyIndex) {
    ctx.db.prepare("INSERT INTO workspace_index_documents (index_name, document_id, entity_id, title, claim, context, metadata, summary, body, status, sensitivity, valid_until, evidence_count, entities_json, dates_json, content_bytes, truncation_reason, source_generation, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run("knowledge", "kr_old", "ke_1", "被删除的旧措辞", "", "", "", "", "legacyonly 已被替换的旧措辞", "active", "normal", null, 0, "[]", "[]", 0, null, 1, FIXTURE_TIME);
  }
  if (withIndexJob) {
    addJob(ctx, { jobId: "job_index", kind: "index_build", status: "pending", aggregateId: "ke_1" });
  }
  if (withDelivery) {
    ctx.db.prepare("INSERT INTO workspace_delivery_runs (delivery_id, run_id, pipeline, snapshot_hash, analysis_hash, markdown_status, status, pipeline_status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run("dlv_1", "run_1", "daily", `sha256:${"a".repeat(64)}`, "analysis_1", "confirmed", "needs_action", "needs_action", FIXTURE_TIME, FIXTURE_TIME);
    ctx.db.prepare("INSERT INTO workspace_delivery_receipts (delivery_id, kind, status, receipt_hash, reason_code, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
      .run("dlv_1", "feishu", "sent_unverified", null, "timeout", FIXTURE_TIME, FIXTURE_TIME);
  }
  return object;
}

function seedCandidatesOnly(ctx) {
  addCandidateBatch(ctx, { batchId: "kcb_1", expectedCount: 1, acceptedCount: 0 });
  addCandidate(ctx, {
    candidateId: "kc_pen",
    status: "pending_review",
    proposal: { kind: "analysis", title: "待定候选", claim: "待定结论", body_markdown: "候选正文" },
  });
}

/** A tampered copy of the verified staging file, in its own import directory. */
function tamperedCopy(built, label, mutate) {
  const root = join(built.importDir, "..", `tamper-${label}`);
  const importDir = join(root, "import");
  cpSync(built.importDir, importDir, { recursive: true });
  const stagingPath = join(importDir, "staging.db");
  const db = openStaging(stagingPath);
  try {
    // A staging file that lost a row is what an import bug looks like, not what
    // the V2 schema allows: the immutable triggers and the foreign keys stop
    // both edits. The assertion is about the verifier catching the result, so
    // the copy is put into that broken state deliberately.
    db.exec("PRAGMA foreign_keys = OFF");
    for (const trigger of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) {
      db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
    }
    mutate(db);
  } finally {
    db.close();
  }
  return { ...built, stagingPath, importDir };
}

describe("T24 逐行对账：删除来源、缺修订、改字段或断关系都被发现", () => {
  it("reconciles the whole fixture, rehearses every journey and never calls out", async () => {
    const ctx = createLegacySource({ label: "t24-ok" });
    try {
      const object = seedStandard(ctx, { withAttachment: true, withContext: true, withLegacyIndex: true, withIndexJob: true });
      const built = await chain(ctx);
      const beforeHash = sha256File(built.stagingPath);

      const verified = await verifyMigration(verifyArgs(built, { object_root: ctx.objectsRoot }));
      assert.equal(verified.ok, true, JSON.stringify(verified.blocking_errors));
      assert.deepEqual(verified.blocking_errors, []);
      for (const id of [
        "staging_file", "index_state", "schema_epoch", "retired_tables_absent", "reconciliation_ledger",
        "reconciliation_targets", "row_digests", "revision_heads", "source_edges",
        "resource_hashes", "unfinished_work", "effective_knowledge", "restored_counters",
      ]) {
        assert.equal(checkOf(verified, id)?.ok, true, `check ${id} should pass`);
      }
      const reportPath = resolve(built.importDir, MIGRATION_REPORT_FILE);
      assert.equal(existsSync(reportPath), true);
      const report = readJson(reportPath);
      assert.equal(report.acceptance.ok, true);
      assert.equal(report.acceptance.acceptance_hash, verified.acceptance_hash);

      // The same inputs verify to the same acceptance hash: the report is a
      // function of the data, not of when it was run.
      const again = await verifyMigration(verifyArgs(built, { object_root: ctx.objectsRoot }));
      assert.equal(again.acceptance_hash, verified.acceptance_hash);

      const rehearsed = await rehearseMigration({ staging_path: built.stagingPath, work_dir: ctx.workDir });
      assert.equal(rehearsed.ok, true, JSON.stringify(rehearsed.blocking_errors));
      assert.equal(rehearsed.external_writes, 0);
      const names = rehearsed.journeys.map((entry) => entry.name);
      for (const journey of [...REHEARSAL_JOURNEYS, "unfinished_operations"]) {
        assert.ok(names.includes(journey), `journey ${journey} should run`);
      }
      assert.equal(rehearsed.journeys.filter((entry) => entry.status === "failed").length, 0);
      assert.equal(existsSync(resolve(ctx.workDir, "rehearsal", REHEARSAL_REPORT_FILE)), true);

      // The rehearsal writes to its copy, never to the verified staging file.
      assert.equal(sha256File(built.stagingPath), beforeHash);

      // The managed object the resource row names is still the object that was
      // hashed; the attachment kept its resource id and gained the mapped source
      // version.
      const db = openStaging(built.stagingPath, { readonly: true });
      try {
        const attachment = db.prepare("SELECT resource_id, source_version_id FROM attachments").get();
        assert.equal(attachment.resource_id, "rs_1");
        assert.equal(attachment.source_version_id, "sv_1");
      } finally {
        db.close();
      }
      void object;
    } finally {
      ctx.close();
    }
  });

  it("catches a deleted source, a missing revision, an edited core row and a dangling head", async () => {
    const ctx = createLegacySource({ label: "t24-tamper" });
    try {
      seedStandard(ctx, { withAttachment: true });
      const built = await chain(ctx);

      const cases = [
        {
          label: "source-deleted",
          mutate: (db) => db.prepare("DELETE FROM knowledge_sources WHERE source_version_id = 'sv_1'").run(),
          check: "row_digests",
        },
        {
          label: "revision-missing",
          mutate: (db) => db.prepare("DELETE FROM knowledge_revisions WHERE revision_id = 'kr_1'").run(),
          check: "row_digests",
        },
        {
          label: "core-row-edited",
          mutate: (db) => db.prepare("UPDATE emails SET subject = 'tampered' WHERE message_id = '<src_1@example.test>'").run(),
          check: "row_digests",
        },
        {
          label: "head-dangling",
          mutate: (db) => db.prepare("INSERT INTO knowledge_entries (entry_id, scope_id, status, kind, sensitivity, version, current_revision_id, identity_key, index_version, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
            .run("ke_bad", "personal", "active", "rule", "normal", 1, "kr_missing", null, 0, FIXTURE_TIME, FIXTURE_TIME),
          check: "revision_heads",
        },
      ];

      for (const item of cases) {
        const tampered = tamperedCopy(built, item.label, item.mutate);
        const verified = await verifyMigration(verifyArgs(tampered, { object_root: ctx.objectsRoot }));
        assert.equal(verified.ok, false, `${item.label} must block`);
        assert.ok(verified.blocking_errors.length > 0, `${item.label} must report blockers`);
        assert.equal(checkOf(verified, item.check)?.ok, false, `${item.label} must fail ${item.check}`);
      }
    } finally {
      ctx.close();
    }
  });
});

describe("T24 无副作用演练：不明投递可见，且不做网络调用", () => {
  it("keeps an unknown delivery state visible and rehearses with zero external writes", async () => {
    const ctx = createLegacySource({ label: "t24-unknown" });
    try {
      seedStandard(ctx, { withDelivery: true });
      const built = await chain(ctx);

      const verified = await verifyMigration(verifyArgs(built, { object_root: ctx.objectsRoot }));
      assert.equal(verified.ok, true, JSON.stringify(verified.blocking_errors));
      const unfinished = checkOf(verified, "unfinished_work");
      assert.equal(unfinished.ok, true);
      assert.ok(unfinished.unknown_effects >= 1, "the unknown delivery state is counted");
      assert.ok(unfinished.unknown_effect_ids.includes("op_delivery_dlv_1"));

      const calls = [];
      const transport = { sendMail: (...args) => { calls.push(args); return { sent: true }; } };
      const rehearsed = await rehearseMigration({
        staging_path: built.stagingPath,
        work_dir: ctx.workDir,
        transport,
      });
      assert.equal(rehearsed.ok, true, JSON.stringify(rehearsed.blocking_errors));
      assert.equal(rehearsed.external_writes, 0);
      assert.equal(calls.length, 0);

      const unknownJourney = rehearsed.journeys.find((entry) => entry.name === "unfinished_operations");
      const listed = unknownJourney.visible.find((row) => row.operation_id === "op_delivery_dlv_1");
      assert.ok(listed, "the unknown effect should be listed in the rehearsal report");
      assert.equal(listed.status, "needs_action");
      assert.equal(listed.effect_state, "unknown");
      assert.equal(listed.attempt, 0);

      // Nothing retried it: the row in the verified staging file is untouched.
      const db = openStaging(built.stagingPath, { readonly: true });
      try {
        const row = db.prepare("SELECT status, effect_state, attempt FROM workspace_operations WHERE operation_id = 'op_delivery_dlv_1'").get();
        assert.equal(row.status, "needs_action");
        assert.equal(row.effect_state, "unknown");
        assert.equal(row.attempt, 0);
      } finally {
        db.close();
      }
    } finally {
      ctx.close();
    }
  });

  it("refuses a database that holds only archived knowledge", async () => {
    const ctx = createLegacySource({ label: "t24-archived" });
    try {
      seedCandidatesOnly(ctx);
      const built = await chain(ctx);
      const verified = await verifyMigration(verifyArgs(built, { object_root: ctx.objectsRoot }));
      assert.equal(verified.ok, false);
      assert.equal(checkOf(verified, "effective_knowledge")?.ok, false);
      assert.ok(verified.blocking_errors.some((blocker) => blocker.code === "KNOWLEDGE_NOT_IMPORTED"));
    } finally {
      ctx.close();
    }
  });
});
