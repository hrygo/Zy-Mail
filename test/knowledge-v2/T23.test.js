/**
 * T23 -- the import into the new 51-table database and the index rebuild.
 *
 * Everything here runs against a legacy database built by the product's own
 * migrations and real files on disk, and the assertions are about what the new
 * database holds afterwards -- not about what the importer said it would do.
 * The three failures this task owns are all quiet ones: a staging file that is
 * published half-written, a relationship that is dropped to make the load
 * succeed, and an index that answers from a revision the entry no longer holds.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { SCHEMA_V2_MIGRATION_ID, readSchemaState } from "../../src/db/schema-v2.js";
import { TOKENIZER_VERSION } from "../../src/knowledge/tokenizer.js";
import { exportSource } from "../../src/migration-v2/export.js";
import {
  IMPORT_BLOCKERS_FILE,
  IMPORT_MANIFEST_FILE,
  STAGING_FILE,
  importSource,
} from "../../src/migration-v2/import.js";
import { buildKnowledgeIndex, verifyKnowledgeIndex } from "../../src/migration-v2/index.js";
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
  addResource,
  addRevision,
  createLegacySource,
  emailIdOf,
  linkEvidence,
  putManagedObject,
  withForeignKeysOff,
} from "./fixtures/migration/legacy-source.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const MIGRATE_CLI = resolve(PROJECT_ROOT, "scripts", "knowledge-v2", "migrate.js");
const STANDARD_ORDINALS = [1, 5, 9];

/** The legacy tables the new database is not allowed to carry forward. */
const RETIRED_TABLES = [
  "knowledge_candidates",
  "knowledge_candidate_batches",
  "workspace_shadow_runs",
  "workspace_index_documents",
  "workspace_index_meta",
  "workspace_projection_policies",
  "workspace_migrations",
];

function readNdjson(path) {
  return readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function sha256File(path) {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

/** Every file under a directory, by relative path, for "nothing changed" claims. */
function hashTree(root) {
  const files = {};
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else files[path.slice(root.length + 1)] = sha256File(path);
    }
  };
  walk(root);
  return files;
}

function tableCount(db) {
  return db.prepare(
    "SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).get().total;
}

function openStaging(path) {
  return createDatabase(path);
}

async function planFor(ctx) {
  const plan = await planMigration({ source_database: ctx.databasePath, data_root: ctx.dataRoot, work_dir: ctx.workDir });
  assert.equal(plan.ok, true, JSON.stringify(plan.blocking_errors));
  return plan;
}

async function exportFixture(ctx) {
  const plan = await planFor(ctx);
  return exportSource({ plan, output_dir: ctx.workDir });
}

function transformFixture(ctx) {
  return transformSource({
    export_dir: ctx.workDir,
    output_dir: join(ctx.root, "transform"),
    object_root: ctx.objectsRoot,
    migration_id: "mig_T23",
    scope_id: "personal",
  });
}

function importFixture(ctx, { outputDir = join(ctx.root, "import"), rebuild = false, hooks = {} } = {}) {
  return importSource({
    export_dir: ctx.workDir,
    transform_dir: join(ctx.root, "transform"),
    output_dir: outputDir,
    migration_id: "mig_T23",
    rebuild,
    hooks,
  });
}

/** The stable error code of a rejected promise, or null when it resolved. */
async function errorCodeOf(value) {
  try {
    await value;
    return null;
  } catch (error) {
    return error.code ?? null;
  }
}

async function errorOf(value) {
  try {
    await value;
    return null;
  } catch (error) {
    return error;
  }
}

/**
 * The standard source: one managed object, one email source with an evidence
 * excerpt, and one active entry whose revision cites ordinals 1/5/9.
 */
function seedStandard(ctx, {
  withCandidates = false,
  withAttachment = false,
  withContext = false,
  withLegacyIndex = false,
  withIndexJob = false,
  currentRevision = "kr_1",
  revisions = null,
  ordinals = STANDARD_ORDINALS,
} = {}) {
  const object = putManagedObject(ctx, "t23 managed object bytes");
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
  addEntry(ctx, { entryId: "ke_1", kind: "rule", status: "active", currentRevisionId: currentRevision });
  for (const spec of revisions ?? [{ revisionId: "kr_1", revisionNo: 1, title: "发布窗口" }]) {
    addRevision(ctx, {
      revisionId: spec.revisionId,
      entryId: "ke_1",
      revisionNo: spec.revisionNo,
      title: spec.title,
      claim: spec.claim ?? "发布只在工作日进行",
      context: spec.context ?? "适用于生产发布",
      factsJson: '{"owner":"ops"}',
      implicationsJson: '["需提前一天通知"]',
      body: spec.body ?? "发布只在工作日进行。\n\n发布前需通知。",
      paragraphs: spec.paragraphs ?? [{ kind: "observation", text: "发布前需通知。", source_indexes: [2] }],
      sources: spec.sources ?? ordinals.map((ordinal) => ({
        ordinal,
        sourceVersionId: "sv_1",
        fingerprint: object.canonicalHash,
        excerpt: `片段${ordinal}`,
      })),
    });
  }
  linkEvidence(ctx, currentRevision, "ev_1");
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

/** The candidate-only shape: no direct knowledge at all. */
function seedCandidatesOnly(ctx) {
  addCandidateBatch(ctx, { batchId: "kcb_1", expectedCount: 1, acceptedCount: 0 });
  addCandidate(ctx, {
    candidateId: "kc_pen",
    status: "pending_review",
    proposal: { kind: "analysis", title: "待定候选", claim: "待定结论", body_markdown: "候选正文" },
  });
}

function indexStaging(path) {
  const db = openStaging(path);
  try {
    return buildKnowledgeIndex({ db });
  } finally {
    db.close();
  }
}

describe("T23 空库、仅旧候选、只有直接知识和混合数据都能导入", () => {
  it("imports an empty source into exactly 51 tables with the epoch-2 baseline", async () => {
    const ctx = createLegacySource({ label: "t23-empty" });
    try {
      await exportFixture(ctx);
      await transformFixture(ctx);
      const imported = await importFixture(ctx);

      assert.equal(imported.manifest.schema.table_count, 51);
      assert.equal(imported.manifest.schema.baseline_migration_id, SCHEMA_V2_MIGRATION_ID);
      const db = openStaging(imported.staging_path);
      try {
        assert.equal(tableCount(db), 51);
        const state = readSchemaState(db);
        assert.equal(state.state, "v2");
        assert.equal(state.epoch, 2);
        assert.deepEqual(
          db.prepare("SELECT id FROM schema_migrations ORDER BY rowid").all().map((row) => row.id),
          [SCHEMA_V2_MIGRATION_ID],
        );
        assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 0);
        assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_sources").get().total, 0);
        assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_terms").get().total, 0);
      } finally {
        db.close();
      }

      const result = indexStaging(imported.staging_path);
      assert.equal(result.entries, 0);
      assert.equal(result.terms, 0);
      assert.equal(result.tables_after, 51);
      assert.equal(result.verify.ok, true);
    } finally {
      ctx.close();
    }
  });

  it("imports a source that holds only undecided candidates, as drafts", async () => {
    const ctx = createLegacySource({ label: "t23-candidates" });
    try {
      seedCandidatesOnly(ctx);
      await exportFixture(ctx);
      const transformed = await transformFixture(ctx);
      const imported = await importFixture(ctx);
      assert.equal(imported.manifest.counts.entries, 1);

      const db = openStaging(imported.staging_path);
      try {
        const entries = db.prepare("SELECT entry_id, status, current_revision_id FROM knowledge_entries").all();
        assert.deepEqual(entries.map((row) => [row.entry_id, row.status]), [["ke_draft_kc_pen", "draft"]]);
        assert.equal(entries[0].current_revision_id, "kr_draft_kc_pen");
        assert.equal(
          db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions").get().total,
          1,
        );
      } finally {
        db.close();
      }

      const result = indexStaging(imported.staging_path);
      assert.equal(result.active, 0);
      assert.equal(result.unsearchable, 1);
      assert.equal(result.terms, 0, "a draft entry is not searchable knowledge");
      assert.equal(result.verify.ok, true);

      const dbAgain = openStaging(imported.staging_path);
      try {
        assert.equal(
          dbAgain.prepare("SELECT index_version FROM knowledge_entries WHERE entry_id = ?").get("ke_draft_kc_pen").index_version,
          TOKENIZER_VERSION,
          "an unsearchable entry is stamped, not left looking forgotten",
        );
      } finally {
        dbAgain.close();
      }
      assert.ok(transformed.manifest.counts.reconciled_rows > 0);
    } finally {
      ctx.close();
    }
  });

  it("imports direct knowledge with the sources and citations the revision cites", async () => {
    const ctx = createLegacySource({ label: "t23-direct" });
    try {
      const object = seedStandard(ctx);
      await exportFixture(ctx);
      await transformFixture(ctx);
      const imported = await importFixture(ctx);

      const db = openStaging(imported.staging_path);
      try {
        const sources = db.prepare("SELECT source_version_id, verification, fingerprint FROM knowledge_sources").all();
        assert.deepEqual(sources.map((row) => [row.source_version_id, row.verification, row.fingerprint]), [
          ["sv_1", "reference_verified", object.canonicalHash],
        ]);
        const revisions = db.prepare("SELECT revision_id, entry_id, citations_json FROM knowledge_revisions").all();
        assert.deepEqual(revisions.map((row) => [row.revision_id, row.entry_id]), [["kr_1", "ke_1"]]);
        const citations = JSON.parse(revisions[0].citations_json);
        assert.deepEqual(citations.map((citation) => citation.id).sort(), [
          "cite_kr_1_1",
          "cite_kr_1_5",
          "cite_kr_1_9",
          "cite_kr_1_ev_1",
        ]);
        assert.equal(
          db.prepare("SELECT current_revision_id FROM knowledge_entries WHERE entry_id = ?").get("ke_1").current_revision_id,
          "kr_1",
        );
      } finally {
        db.close();
      }

      const result = indexStaging(imported.staging_path);
      assert.equal(result.active, 1);
      assert.equal(result.unsearchable, 0);
      assert.ok(result.terms > 0, "the active revision's words have to be findable");
      assert.equal(result.verify.ok, true);
    } finally {
      ctx.close();
    }
  });

  it("imports the mixed shape: knowledge, drafts, an attachment, a context link and an old job", async () => {
    const ctx = createLegacySource({ label: "t23-mixed" });
    try {
      const object = seedStandard(ctx, {
        withCandidates: true,
        withAttachment: true,
        withContext: true,
        withIndexJob: true,
      });
      await exportFixture(ctx);
      await transformFixture(ctx);
      const imported = await importFixture(ctx);
      assert.equal(imported.manifest.counts.entries, 2);
      assert.equal(imported.manifest.counts.revisions, 2);

      const db = openStaging(imported.staging_path);
      try {
        const entries = db.prepare("SELECT entry_id, status FROM knowledge_entries ORDER BY entry_id").all();
        assert.deepEqual(entries.map((row) => [row.entry_id, row.status]), [
          ["ke_1", "active"],
          ["ke_draft_kc_pen", "draft"],
        ]);
        const attachment = db.prepare("SELECT id, email_id, source_version_id, resource_id, object_hash FROM attachments").get();
        assert.equal(attachment.source_version_id, "sv_1");
        assert.equal(attachment.resource_id, "rs_1");
        assert.equal(attachment.object_hash, object.objectHash);
        assert.equal(
          db.prepare("SELECT entry_id FROM context_knowledge WHERE context_id = ?").get("ctx_1").entry_id,
          "ke_1",
        );
        const job = db.prepare("SELECT status, next_run_at, kind FROM workspace_operations WHERE operation_id = ?").get("job_index");
        assert.equal(job.status, "cancelled");
        assert.equal(job.next_run_at, null, "a superseded index job must not be resumable");
        assert.equal(job.kind, "maintenance");
      } finally {
        db.close();
      }

      const result = indexStaging(imported.staging_path);
      assert.equal(result.active, 1);
      assert.equal(result.unsearchable, 1);
      assert.equal(result.verify.ok, true);
    } finally {
      ctx.close();
    }
  });
});

describe("T23 所有外键保持开启，核心表逐行哈希与源一致", () => {
  it("verifies every retained core table and rewrites only the attachment source column", async () => {
    const ctx = createLegacySource({ label: "t23-hashes" });
    try {
      seedStandard(ctx, { withCandidates: true, withAttachment: true, withContext: true });
      await exportFixture(ctx);
      await transformFixture(ctx);
      const imported = await importFixture(ctx);

      assert.equal(imported.manifest.foreign_keys.enforced, true);
      assert.equal(imported.manifest.foreign_keys.checked, true);
      assert.deepEqual(imported.manifest.foreign_keys.violations, []);
      assert.equal(imported.manifest.integrity_check, "ok");

      const byTable = new Map(imported.manifest.core_tables.map((row) => [row.table, row]));
      assert.equal(byTable.size, 43, "43 = 44 retained tables minus schema_migrations");
      assert.equal(byTable.get("attachments").diff, "source_id_renamed_to_source_version_id");
      assert.equal(byTable.get("emails").diff, "none");
      assert.equal(byTable.get("context_knowledge").diff, "none");
      for (const row of imported.manifest.core_tables) {
        assert.equal(row.verified, true, `${row.table} rows must match the source it came from`);
        assert.equal(row.imported_rows, row.source_rows, `${row.table} row count`);
      }
      const archived = imported.manifest.archived.map((row) => row.table);
      assert.equal(archived.includes("schema_migrations"), true, "the old migration history is archived, not imported");
      assert.equal(archived.includes("workspace_index_documents"), true);
      assert.equal(archived.includes("knowledge_candidate_batches"), true);
      for (const table of archived) {
        assert.equal(
          imported.manifest.core_tables.some((row) => row.table === table),
          false,
          `${table} is archived and must not also be imported as a live table`,
        );
      }

      const db = openStaging(imported.staging_path);
      try {
        assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
        assert.equal(tableCount(db), 51);
        assert.equal(
          db.prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE sql IS NOT NULL AND UPPER(sql) LIKE '%VIRTUAL TABLE%'").get().total,
          0,
        );
        const attachmentColumns = db.prepare("PRAGMA table_info(attachments)").all().map((column) => column.name);
        assert.equal(attachmentColumns.includes("source_version_id"), true);
        assert.equal(attachmentColumns.includes("source_id"), false);
        for (const table of RETIRED_TABLES) {
          assert.equal(
            db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
            undefined,
            `${table} must not come back`,
          );
        }
      } finally {
        db.close();
      }
      assert.equal(existsSync(`${imported.staging_path}-wal`), false, "a staging file is one file");
      assert.equal(existsSync(`${imported.staging_path}-shm`), false);
    } finally {
      ctx.close();
    }
  });

  it("reports a relationship with no target instead of dropping the orphan", async () => {
    const ctx = createLegacySource({ label: "t23-orphan" });
    try {
      seedStandard(ctx);
      ctx.db.prepare("INSERT INTO office_contexts (context_id, version, kind, title, summary, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run("ctx_1", 1, "project", "发布流程", "", "active", FIXTURE_TIME, FIXTURE_TIME);
      // The source already pointed at an entry that is not there; foreign keys
      // were off when it was written, which is how a real legacy database ends
      // up in this shape.
      withForeignKeysOff(ctx, () => {
        ctx.db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?,?,?)")
          .run("ctx_1", "ke_missing", FIXTURE_TIME);
      });

      const plan = await planFor(ctx);
      assert.equal(plan.source.foreign_key_violations, 1, "the fixture really does hold a broken relationship");
      await exportFixture(ctx);
      await transformFixture(ctx);

      const importDir = join(ctx.root, "import");
      assert.equal(await errorCodeOf(importFixture(ctx, { outputDir: importDir })), "IMPORT_FOREIGN_KEY_VIOLATION");
      assert.equal(existsSync(join(importDir, STAGING_FILE)), false, "a rejected import publishes nothing");
      const blockers = readJson(join(importDir, IMPORT_BLOCKERS_FILE));
      assert.equal(blockers.blockers[0].code, "IMPORT_FOREIGN_KEY_VIOLATION");
      assert.equal(blockers.blockers[0].details.violations[0].table, "context_knowledge");
    } finally {
      ctx.close();
    }
  });
});

describe("T23 导入崩溃后重建 staging，且不碰原库", () => {
  it("publishes no staging file when a run dies after a committed entry, and leaves the source byte-identical", async () => {
    const ctx = createLegacySource({ label: "t23-crash" });
    try {
      seedStandard(ctx, { withCandidates: true, withAttachment: true });
      await exportFixture(ctx);
      await transformFixture(ctx);
      const importDir = join(ctx.root, "import");
      const sourceBefore = sha256File(ctx.databasePath);
      const rawBefore = hashTree(join(ctx.workDir, "raw"));
      const targetBefore = hashTree(join(ctx.root, "transform", "target"));

      const crash = await errorOf(importFixture(ctx, {
        outputDir: importDir,
        hooks: {
          afterEntry: ({ index }) => {
            if (index === 0) throw new Error("simulated crash");
          },
        },
      }));
      assert.match(String(crash?.message), /simulated crash/);

      const leftovers = readdirSync(importDir);
      assert.deepEqual(leftovers, [], `a crashed import leaves nothing behind, found ${leftovers.join(", ")}`);
      assert.equal(sha256File(ctx.databasePath), sourceBefore, "the source database is not the importer's to change");
      assert.deepEqual(hashTree(join(ctx.workDir, "raw")), rawBefore);
      assert.deepEqual(hashTree(join(ctx.root, "transform", "target")), targetBefore);

      const rebuilt = await importFixture(ctx, { outputDir: importDir });
      assert.equal(existsSync(rebuilt.staging_path), true);
      assert.equal(existsSync(join(importDir, IMPORT_MANIFEST_FILE)), true);
      const db = openStaging(rebuilt.staging_path);
      try {
        assert.equal(tableCount(db), 51);
        assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 2);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      } finally {
        db.close();
      }
    } finally {
      ctx.close();
    }
  });

  it("refuses to overwrite a completed staging, and rebuilds it only when asked", async () => {
    const ctx = createLegacySource({ label: "t23-rebuild" });
    try {
      seedStandard(ctx);
      await exportFixture(ctx);
      await transformFixture(ctx);
      const importDir = join(ctx.root, "import");
      const first = await importFixture(ctx, { outputDir: importDir });

      const secondAttempt = await errorOf(importFixture(ctx, { outputDir: importDir }));
      assert.equal(secondAttempt.code, "IMPORT_TARGET_EXISTS");
      assert.equal(sha256File(first.staging_path), first.staging_sha256, "the refusal left the staging file alone");

      const rebuilt = await importFixture(ctx, { outputDir: importDir, rebuild: true });
      assert.equal(rebuilt.manifest.import_hash, first.manifest.import_hash, "a rebuild of the same input is the same database");
      assert.deepEqual(
        readdirSync(importDir).sort(),
        [IMPORT_MANIFEST_FILE, STAGING_FILE].sort(),
        "a rebuild replaces the file instead of stacking copies beside it",
      );
      const db = openStaging(rebuilt.staging_path);
      try {
        assert.equal(tableCount(db), 51);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      } finally {
        db.close();
      }
    } finally {
      ctx.close();
    }
  });
});

describe("T23 只按当前 active 修订建索引", () => {
  it("indexes the current revision only and never copies the legacy index", async () => {
    const ctx = createLegacySource({ label: "t23-index" });
    try {
      seedStandard(ctx, {
        withLegacyIndex: true,
        revisions: [
          {
            revisionId: "kr_old",
            revisionNo: 1,
            title: "被删除的旧措辞",
            claim: "旧结论",
            paragraphs: [{ kind: "observation", text: "旧结论文本仍需保留。", source_indexes: [0] }],
            sources: [{ ordinal: 2, sourceVersionId: "sv_1", excerpt: "旧片段" }],
          },
          { revisionId: "kr_1", revisionNo: 2, title: "发布窗口" },
        ],
      });
      await exportFixture(ctx);
      await transformFixture(ctx);
      const imported = await importFixture(ctx);

      const db = openStaging(imported.staging_path);
      try {
        assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions").get().total, 2, "history is preserved");
      } finally {
        db.close();
      }

      const result = indexStaging(imported.staging_path);
      assert.equal(result.active, 1);
      assert.ok(result.terms > 0);

      const after = openStaging(imported.staging_path);
      try {
        assert.equal(
          after.prepare("SELECT COUNT(*) AS total FROM knowledge_terms WHERE revision_id <> ?").get("kr_1").total,
          0,
          "only the revision the entry currently holds may answer a search",
        );
        assert.equal(
          after.prepare("SELECT COUNT(*) AS total FROM knowledge_terms WHERE revision_id = ?").get("kr_1").total > 0,
          true,
        );
        assert.equal(
          after.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'workspace_index_documents'").get(),
          undefined,
          "the legacy index is archived, not copied",
        );
        assert.equal(verifyKnowledgeIndex({ db: after }).ok, true);
      } finally {
        after.close();
      }
    } finally {
      ctx.close();
    }
  });

  it("does not resurrect old index tables or the pending job that maintained them", async () => {
    const ctx = createLegacySource({ label: "t23-jobs" });
    try {
      seedStandard(ctx, { withIndexJob: true, withLegacyIndex: true, withCandidates: true });
      await exportFixture(ctx);
      await transformFixture(ctx);
      const imported = await importFixture(ctx);

      const before = openStaging(imported.staging_path);
      let operationsBefore;
      try {
        operationsBefore = before.prepare(
          "SELECT COUNT(*) AS total, SUM(status = 'cancelled') AS cancelled FROM workspace_operations",
        ).get();
        assert.equal(before.prepare("SELECT status FROM workspace_operations WHERE operation_id = ?").get("job_index").status, "cancelled");
      } finally {
        before.close();
      }

      const result = indexStaging(imported.staging_path);
      assert.equal(result.operations, operationsBefore.total, "rebuilding the index touches no operation ledger row");
      assert.equal(result.tables_after, 51);

      const after = openStaging(imported.staging_path);
      try {
        const operationsAfter = after.prepare(
          "SELECT COUNT(*) AS total, SUM(status = 'cancelled') AS cancelled FROM workspace_operations",
        ).get();
        assert.equal(Number(operationsAfter.total), Number(operationsBefore.total));
        assert.equal(Number(operationsAfter.cancelled), Number(operationsBefore.cancelled));
        for (const table of ["workspace_index_meta", "workspace_index_documents"]) {
          assert.equal(
            after.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
            undefined,
          );
        }
      } finally {
        after.close();
      }
    } finally {
      ctx.close();
    }
  });
});

describe("T23 CLI 把 journal 推进到 indexed，并拒绝没有 --rebuild 的重复导入", () => {
  it("runs plan -> backup -> export -> transform -> import -> index against a real backup", () => {
    const ctx = createLegacySource({ label: "t23-cli" });
    try {
      seedStandard(ctx, { withAttachment: true, withCandidates: true });
      const run = (args) => JSON.parse(execFileSync(process.execPath, [MIGRATE_CLI, ...args], { encoding: "utf8" }));
      const statePath = join(ctx.workDir, "migration-state.json");
      assert.equal(run(["plan", "--source", ctx.databasePath, "--work-dir", ctx.workDir, "--data-root", ctx.dataRoot]).ok, true);
      assert.equal(run(["backup", "--plan", join(ctx.workDir, "plan.json"), "--confirm-quiesced"]).ok, true);
      assert.equal(run(["export", "--state", statePath]).ok, true);
      assert.equal(run(["transform", "--state", statePath]).ok, true);

      const imported = run(["import", "--state", statePath]);
      assert.equal(imported.ok, true);
      assert.equal(imported.phase, "imported");
      assert.equal(imported.tables, 51);
      assert.equal(imported.entries, 2);
      assert.equal(existsSync(imported.staging_db), true);
      assert.equal(sha256File(imported.staging_db), imported.staging_sha256);

      // A second import without --rebuild must fail by name, not overwrite --
      // and the flag itself has to be the thing that makes it possible.
      const refusal = (() => {
        try {
          execFileSync(process.execPath, [MIGRATE_CLI, "import", "--state", statePath], { encoding: "utf8" });
          return null;
        } catch (error) {
          return JSON.parse(error.stdout);
        }
      })();
      assert.equal(refusal.ok, false);
      assert.equal(refusal.error.code, "IMPORT_TARGET_EXISTS");
      assert.equal(sha256File(imported.staging_db), imported.staging_sha256);

      const rebuilt = run(["import", "--state", statePath, "--rebuild"]);
      assert.equal(rebuilt.ok, true);
      assert.equal(rebuilt.import_hash, imported.import_hash);

      const indexed = run(["index", "--state", statePath]);
      assert.equal(indexed.ok, true);
      assert.equal(indexed.phase, "indexed");
      assert.equal(indexed.verified, true);
      assert.equal(indexed.tables, 51);

      const state = readJson(statePath);
      assert.equal(state.phase, "indexed");
      assert.equal(state.last_completed_step, "index");
      assert.equal(state.writes_enabled, false, "accepting the staging database does not open writes");
      assert.equal(state.staging_db, rebuilt.staging_db);
      assert.equal(state.staging_sha256, rebuilt.staging_sha256);
      const report = readJson(state.index_report);
      assert.equal(report.verify.ok, true);
      assert.equal(report.tables_after, 51);

      const db = openStaging(rebuilt.staging_db);
      try {
        assert.equal(tableCount(db), 51);
        assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_terms").get().total > 0, true);
      } finally {
        db.close();
      }
    } finally {
      ctx.close();
    }
  });
});
