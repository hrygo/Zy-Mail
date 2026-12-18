/**
 * T32 -- a database that actually ran 1.17.x migrates, not just the snapshot.
 *
 * The audited source baseline is 83 tables and 31 migrations, and none of them
 * is derived. A database from a real 1.17.x installation is not that: the mail
 * index is built on demand (`emails_fts*`), older builds left
 * `evidence_fts*`/`knowledge_fts*` behind, and the first directory sync creates
 * `oab_contacts`. Refusing the whole database because of them made the plan
 * unsupported for every user who had ever rebuilt search or synced contacts.
 *
 * There are two halves to the fix, and both are asserted here:
 *
 * - The recognisable ones are classified rather than refused. The derived
 *   indexes are rebuilt by the target and are not copied into the export; the
 *   directory cache travels, because it is real data the user already paid a
 *   sync for and the target has no other way to reconstruct it offline.
 * - Everything else still fails closed. A table that merely *looks* like an
 *   extra cache is exactly the shape a silent drop would take, so the
 *   recognition is a named list plus the derived-index pattern, never "any
 *   table the baseline does not describe".
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createAuxiliaryTables } from "../../src/db/auxiliary-tables.js";
import { createDatabase } from "../../src/db/driver.js";
import { createSearchIndexSchema, rebuildEmailsFts } from "../../src/db/index.js";
import { assertKnowledgeOutput } from "../../src/knowledge/contracts.js";
import { createLocalCliPrincipal } from "../../src/knowledge/policy.js";
import { createReadService } from "../../src/knowledge/read.js";
import { DERIVED_INDEX_TABLE, v2TableCounts, verifySchemaV2 } from "../../src/db/schema-v2.js";
import { hashCanonical } from "../../src/workspace/canonical.js";
import { RAW_DIRECTORY, exportSource } from "../../src/migration-v2/export.js";
import { coreInsertOrder, importSource } from "../../src/migration-v2/import.js";
import { buildKnowledgeIndex } from "../../src/migration-v2/index.js";
import { planMigration } from "../../src/migration-v2/plan.js";
import { rehearseMigration } from "../../src/migration-v2/rehearse.js";
import { transformSource } from "../../src/migration-v2/transform.js";
import { readContractCheck, verifyMigration } from "../../src/migration-v2/verify.js";
import {
  FIXTURE_TIME,
  addEmailSource,
  addEntry,
  addEvidence,
  addResource,
  addRevision,
  createLegacySource,
  putManagedObject,
} from "./fixtures/migration/legacy-source.js";

const MIGRATION_ID = "mig_T32";
/**
 * The origin fields `state.schema.json` allows, restated here on purpose.
 *
 * This test is about the boundary between what the migration stores and what a
 * reader may receive, so the list has to come from the contract rather than
 * from the projection under test — otherwise the test would agree with whatever
 * the implementation happens to do.
 */
const READ_CONTRACT_ORIGIN_FIELDS = new Set([
  "migration_id",
  "source_row_hash",
  "archive_manifest_hash",
  "legacy_artifact_source_version_id",
  "original_entry_status",
  "empty_legacy_entry",
]);
const CONTACTS = [
  { email: "alpha@example.test", name: "甲" },
  { email: "bravo@example.test", name: "乙" },
  { email: "charlie@example.test", name: "丙" },
];

function readNdjson(path) {
  return readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
}

function openStaging(path) {
  return createDatabase(path);
}

/**
 * Store a revision the import does not currently produce.
 *
 * `knowledge_revisions` refuses UPDATE and DELETE on purpose, so a test that
 * wants to hand the reader a stored shape has to insert a new row built from an
 * existing one — the same way any other writer would — and then point the entry
 * at it through the one column that is allowed to move.
 */
function insertDerivedRevision(db, { sourceRevisionId, entryId, revisionId, document, citations = [] }) {
  const revisionColumns = db.prepare("SELECT name FROM pragma_table_info('knowledge_revisions')").all().map((row) => row.name);
  const template = db.prepare("SELECT * FROM knowledge_revisions WHERE revision_id = ?").get(sourceRevisionId);
  const revision = {
    ...template,
    entry_id: entryId,
    revision_id: revisionId,
    revision_no: template.revision_no + 1,
    document_json: JSON.stringify(document),
    citations_json: JSON.stringify(citations),
  };
  db.prepare(`INSERT INTO knowledge_revisions (${revisionColumns.join(",")}) VALUES (${revisionColumns.map(() => "?").join(",")})`)
    .run(...revisionColumns.map((column) => revision[column] ?? null));
  db.prepare("UPDATE knowledge_entries SET current_revision_id = ? WHERE entry_id = ?").run(revisionId, entryId);
  return entryId;
}

/**
 * The legacy reference fingerprint, recomputed from the contract rather than
 * from the mapper under test: the domain, the version and the field list are
 * what 1.17.x wrote, so the test has to state them independently.
 */
function legacyEmailReferenceFingerprint(row) {
  const text = (value) => (value === undefined || value === null ? null : (typeof value === "string" ? value : String(value)));
  return hashCanonical("source-reference-email", 1, {
    schema_version: 1,
    api_mid: text(row.api_mid),
    message_id: text(row.message_id),
    subject: text(row.subject),
    from_addr: text(row.from_addr),
    from_name: text(row.from_name),
    to_addr: text(row.to_addr),
    cc_addr: text(row.cc_addr),
    to_list: text(row.to_list),
    cc_list: text(row.cc_list),
    date: text(row.date),
    direction: text(row.direction),
    thread_id: text(row.thread_id),
    thread_source: text(row.thread_source),
    thread_root_api_mid: text(row.thread_root_api_mid),
    thread_updated_at: text(row.thread_updated_at),
    in_reply_to: text(row.in_reply_to),
    references_hdr: text(row.references_hdr),
    text_body: text(row.text_body),
    html_body: text(row.html_body),
  });
}

async function planFor(ctx) {
  return planMigration({ source_database: ctx.databasePath, data_root: ctx.dataRoot, work_dir: ctx.workDir });
}

/** plan -> export -> transform -> import, with the intermediate paths kept. */
async function chainToStaging(ctx) {
  const plan = await planFor(ctx);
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
  return { plan, exported, transformDir, transformed, importDir, imported };
}

/**
 * One draft whose approval request only validates once its parents are loaded:
 * the trigger reads `mail_drafts` at insert time, so an alphabetical load
 * (`mail_approval_requests` before `mail_drafts`) refuses it.
 */
function seedDraftChain(ctx) {
  // The legacy trigger refuses a current revision the draft does not have yet,
  // so a real 1.17.x draft is born headless and gets its revision by UPDATE --
  // which is also why the new import has to load drafts before the requests
  // that read them.
  ctx.db.prepare("INSERT INTO mail_drafts (draft_id, version, current_revision_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .run("dr_1", 1, null, "awaiting_confirmation", FIXTURE_TIME, FIXTURE_TIME);
  ctx.db.prepare("INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("dv_1", "dr_1", 1, `sha256:${"1".repeat(64)}`, '["wang@example.test"]', "[]", "[]", "值班表确认", "<p>请确认</p>", "new", "local_user", FIXTURE_TIME);
  ctx.db.prepare("UPDATE mail_drafts SET current_revision_id = ? WHERE draft_id = ?").run("dv_1", "dr_1");
  ctx.db.prepare("INSERT INTO mail_approval_requests (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, approved_at, approved_by, force_approved) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("ar_1", "dr_1", "dv_1", `sha256:${"1".repeat(64)}`, `sha256:${"2".repeat(64)}`, "local_user", "cli_send", "approved", FIXTURE_TIME, FIXTURE_TIME, FIXTURE_TIME, "local_user", 0);
  ctx.db.prepare("INSERT INTO api_idempotency (operation_id, operation, request_hash, state, result_type, result_id, response_json, expires_at, tombstone_until, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run("mail-draft:create:req_t32", "mail_draft_create", `sha256:${"3".repeat(64)}`, "completed", "mail_draft", "dr_1", '{"draft_id":"dr_1"}', FIXTURE_TIME, null, FIXTURE_TIME, FIXTURE_TIME);
}

/**
 * One entry with a source, plus the three shapes a real 1.17.x database has
 * and the audited snapshot does not: a rebuilt mail index, the dead knowledge
 * indexes older builds left behind, and a populated directory cache.
 */
function seedReal117(ctx) {
  const object = putManagedObject(ctx, "t32 managed object bytes");
  addResource(ctx, { resourceId: "rs_1", object, kind: "attachment", size: object.bytes.length });
  addEmailSource(ctx, {
    sourceId: "src_1",
    sourceVersionId: "sv_1",
    resourceId: "rs_1",
    object,
    canonicalHash: object.canonicalHash,
    subject: "发布窗口确认",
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
    body: "发布只在工作日进行。",
  });

  // The mail index the product builds on demand: the virtual table and its
  // shadow tables, populated from the mail rows that are already here.
  createSearchIndexSchema(ctx.db);
  assert.equal(rebuildEmailsFts(ctx.db), true);

  // The two dead indexes: no current code writes or reads them, but a machine
  // that has been upgraded across several builds still has the files.
  for (const table of ["knowledge_fts", "evidence_fts"]) {
    ctx.db.exec(`CREATE VIRTUAL TABLE ${table} USING fts5(body)`);
    ctx.db.prepare(`INSERT INTO ${table}(body) VALUES (?)`).run(`已废弃的索引行 ${table}`);
  }

  createAuxiliaryTables(ctx.db, ["oab_contacts"]);
  const insert = ctx.db.prepare(
    "INSERT INTO oab_contacts (email, name, mobile, duty, dept, oab_id, updated_at) VALUES (?,?,?,?,?,?,?)",
  );
  for (const [index, contact] of CONTACTS.entries()) {
    insert.run(contact.email, contact.name, "", "", "技术部", `oab_${index}`, "2026-01-01T00:00:00+08:00");
  }
}

describe("T32 1.17.x 实库里的派生索引与运行时缓存被分类，而不是被拒绝", () => {
  it("plans a 1.17.x database that carries a mail index, dead knowledge indexes and the directory cache", async () => {
    const ctx = createLegacySource({ label: "t32-plan" });
    try {
      seedReal117(ctx);
      const plan = await planFor(ctx);
      assert.equal(plan.ok, true, JSON.stringify(plan.blocking_errors));
      assert.deepEqual(plan.blocking_errors, []);

      assert.deepEqual(plan.source.auxiliary_tables, ["oab_contacts"]);
      // The mail index is the one derived family a healthy V2 database keeps,
      // so it is reported in its own bucket; the dead knowledge indexes are
      // reported as derived indexes that the target must not carry.
      for (const name of ["emails_fts", "emails_fts_data", "emails_fts_idx"]) {
        assert.ok(plan.source.mail_fts_tables.includes(name), `${name} should be classified as the mail index`);
      }
      const derived = plan.source.derived_index_tables;
      for (const name of ["knowledge_fts", "evidence_fts"]) {
        assert.ok(derived.includes(name), `${name} should be classified as a dead derived index`);
      }
      // The pattern is a shape, not "anything with fts in it": the mail table
      // itself is not a derived index, and the audited tables are untouched.
      for (const name of ["emails", "attachments", "knowledge_entries"]) {
        assert.ok(!derived.includes(name), `${name} is not a derived index`);
        assert.ok(!plan.source.mail_fts_tables.includes(name), `${name} is not a mail index table`);
      }
      assert.ok(plan.source.table_count > 83, "the extra tables are still counted in the source");
    } finally {
      ctx.close();
    }
  });

  it("carries the directory cache, drops the derived indexes and verifies the result", async () => {
    const ctx = createLegacySource({ label: "t32-chain" });
    try {
      seedReal117(ctx);
      const plan = await planFor(ctx);
      assert.equal(plan.ok, true, JSON.stringify(plan.blocking_errors));

      const exported = await exportSource({ plan, output_dir: ctx.workDir });
      for (const name of exported.manifest.derived_indexes_not_exported) {
        assert.ok(DERIVED_INDEX_TABLE.test(name), `${name} should match the derived-index shape`);
      }
      assert.ok(exported.manifest.derived_indexes_not_exported.includes("knowledge_fts"));
      assert.equal(existsSync(join(ctx.workDir, RAW_DIRECTORY, "knowledge_fts.ndjson")), false);
      assert.equal(existsSync(join(ctx.workDir, RAW_DIRECTORY, "oab_contacts.ndjson")), true);

      const transformDir = join(ctx.root, "transform");
      const transformed = await transformSource({
        export_dir: ctx.workDir,
        output_dir: transformDir,
        object_root: ctx.objectsRoot,
        migration_id: MIGRATION_ID,
        scope_id: "personal",
      });
      const reconciliation = readNdjson(transformed.reconciliation_path);
      assert.equal(
        reconciliation.some((line) => DERIVED_INDEX_TABLE.test(line.source_table)),
        false,
        "no derived index row is reconciled as carried data",
      );
      const contactLines = reconciliation.filter((line) => line.source_table === "oab_contacts");
      assert.equal(contactLines.length, CONTACTS.length);
      assert.deepEqual([...new Set(contactLines.map((line) => line.disposition))], ["imported"]);

      const importDir = join(ctx.root, "import");
      const imported = await importSource({
        export_dir: ctx.workDir,
        transform_dir: transformDir,
        output_dir: importDir,
        migration_id: MIGRATION_ID,
      });
      assert.equal(imported.manifest.schema.table_count, 51);
      assert.equal(imported.manifest.schema.raw_table_count, 52, "the cache is the one extra table");
      assert.deepEqual(imported.manifest.schema.auxiliary_tables, ["oab_contacts"]);

      // The index step's own guard is one of the places that used to refuse a
      // database with the cache present, so it is exercised rather than
      // skipped: the count it asserts is the baseline bucket.
      const staging = openStaging(imported.staging_path);
      try {
        const counts = v2TableCounts(staging);
        assert.equal(counts.baseline.length, 51);
        assert.deepEqual(counts.auxiliary, ["oab_contacts"]);
        assert.deepEqual(counts.derived_index, []);
        assert.equal(verifySchemaV2(staging).ok, true, JSON.stringify(verifySchemaV2(staging).problems));
        const targetTables = staging.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
          .map((row) => row.name);
        assert.deepEqual(
          targetTables.filter((name) => DERIVED_INDEX_TABLE.test(name)),
          [],
          "the target database holds none of the source's derived indexes",
        );
        assert.deepEqual(
          staging.prepare("SELECT email, name, dept FROM oab_contacts ORDER BY email").all()
            .map((row) => ({ email: row.email, name: row.name, dept: row.dept })),
          CONTACTS.map((contact) => ({ email: contact.email, name: contact.name, dept: "技术部" })),
        );
      } finally {
        staging.close();
      }

      const indexing = openStaging(imported.staging_path);
      try {
        const indexed = buildKnowledgeIndex({ db: indexing });
        assert.equal(indexed.tables_after, 51);
        assert.deepEqual(indexed.auxiliary_tables, ["oab_contacts"]);
      } finally {
        indexing.close();
      }

      const verified = await verifyMigration({
        staging_path: imported.staging_path,
        import_dir: importDir,
        transform_dir: transformDir,
        export_dir: ctx.workDir,
        object_root: ctx.objectsRoot,
        migration_id: MIGRATION_ID,
      });
      assert.equal(verified.ok, true, JSON.stringify(verified.blocking_errors));

      const rehearsed = await rehearseMigration({ staging_path: imported.staging_path, work_dir: ctx.workDir });
      assert.equal(rehearsed.ok, true, JSON.stringify(rehearsed.blocking_errors));
      assert.deepEqual(rehearsed.blocking_errors, []);
      assert.equal(rehearsed.report.summary.tables, 51);
    } finally {
      ctx.close();
    }
  });

  it("still fails closed on an extra table the audit does not recognise", async () => {
    const ctx = createLegacySource({ label: "t32-unknown" });
    try {
      // Looks like a cache, is not the cache: the recognition is a named list,
      // so this has to be refused rather than swept up by the new buckets.
      ctx.db.exec("CREATE TABLE contact_cache (email TEXT PRIMARY KEY, name TEXT)");
      const plan = await planFor(ctx);
      assert.equal(plan.ok, false);
      assert.deepEqual(plan.blocking_errors.map((error) => error.code), ["SOURCE_SCHEMA_UNSUPPORTED"]);
      assert.match(JSON.stringify(plan.blocking_errors), /contact_cache/);
    } finally {
      ctx.close();
    }
  });

  it("materializes a reference-only citation instead of blocking it", async () => {
    const ctx = createLegacySource({ label: "t32-reference" });
    try {
      // 1.17.x's default write path: `source_version_id` NULL, the stable id
      // and the header fingerprint are the identity. One citation still
      // recomputes to the stored fingerprint, the other's mail has moved on.
      const object = putManagedObject(ctx, "t32 reference object bytes");
      addResource(ctx, { resourceId: "rs_ref", object, kind: "attachment", size: object.bytes.length });
      const source = addEmailSource(ctx, {
        sourceId: "src_ref",
        sourceVersionId: "sv_ref",
        resourceId: "rs_ref",
        object,
        canonicalHash: object.canonicalHash,
        subject: "值班安排通知",
      });
      const email = ctx.db.prepare("SELECT * FROM emails WHERE id = ?").get(source.emailId);
      addEntry(ctx, { entryId: "ke_ref", kind: "rule", status: "active", currentRevisionId: "kr_ref" });
      addRevision(ctx, {
        revisionId: "kr_ref",
        entryId: "ke_ref",
        revisionNo: 1,
        title: "值班要求",
        claim: "值班需保证电话 24 小时开机",
        paragraphs: [],
        sources: [
          {
            ordinal: 1,
            sourceVersionId: null,
            stableId: email.api_mid,
            fingerprint: legacyEmailReferenceFingerprint(email),
            excerpt: "值班人员应保证电话 24 小时开机",
          },
          {
            ordinal: 2,
            sourceVersionId: null,
            stableId: "mid:changed-since",
            fingerprint: `sha256:${"0".repeat(64)}`,
            excerpt: "邮件已不可核实的引用",
          },
        ],
      });

      const built = await chainToStaging(ctx);
      const staging = openStaging(built.imported.staging_path);
      try {
        const synthesized = staging.prepare(
          "SELECT verification, source_key, json_extract(provenance_json, '$.reference_check') AS reference_check FROM knowledge_sources WHERE json_extract(provenance_json, '$.origin_kind') = 'migration_reference' ORDER BY source_key",
        ).all().map((row) => ({ verification: row.verification, source_key: row.source_key, reference_check: row.reference_check }));
        assert.deepEqual(synthesized.map((row) => [row.verification, row.reference_check]).sort(), [
          ["missing", "record_absent"],
          ["reference_verified", "fingerprint_match"],
        ]);

        const sourceIds = new Set(staging.prepare("SELECT source_version_id FROM knowledge_sources").all().map((row) => row.source_version_id));
        const citations = JSON.parse(staging.prepare("SELECT citations_json FROM knowledge_revisions WHERE revision_id = 'kr_ref'").get().citations_json);
        assert.equal(citations.length, 2, "both legacy citations survive the conversion");
        for (const citation of citations) {
          assert.ok(sourceIds.has(citation.source_version_id), "each citation resolves to a real version row");
        }
      } finally {
        staging.close();
      }

      const indexing = openStaging(built.imported.staging_path);
      try {
        buildKnowledgeIndex({ db: indexing });
      } finally {
        indexing.close();
      }
      const verified = await verifyMigration({
        staging_path: built.imported.staging_path,
        import_dir: built.importDir,
        transform_dir: built.transformDir,
        export_dir: ctx.workDir,
        object_root: ctx.objectsRoot,
        migration_id: MIGRATION_ID,
      });
      assert.equal(verified.ok, true, JSON.stringify(verified.blocking_errors));
      const readCheck = verified.checks.find((check) => check.id === "read_contract");
      assert.ok(readCheck, "verify must read every migrated entry through the shipped reader");
      assert.equal(readCheck.ok, true);
      assert.ok(readCheck.checked >= 1, `the read check has to cover the migrated entries: ${JSON.stringify(readCheck)}`);
    } finally {
      ctx.close();
    }
  });

  it("loads the draft chain before the tables whose triggers read it", async () => {
    const ctx = createLegacySource({ label: "t32-drafts" });
    try {
      seedDraftChain(ctx);
      // The dependency, stated as a unit: revisions, then drafts, then the
      // requests and attempts that read them.
      assert.deepEqual(
        coreInsertOrder(["mail_delivery_attempts", "mail_approval_requests", "mail_drafts", "mail_draft_revisions"]),
        ["mail_draft_revisions", "mail_drafts", "mail_approval_requests", "mail_delivery_attempts"],
      );

      const built = await chainToStaging(ctx);
      const staging = openStaging(built.imported.staging_path);
      try {
        assert.equal(staging.prepare("SELECT COUNT(*) AS n FROM mail_drafts").get().n, 1);
        assert.equal(staging.prepare("SELECT COUNT(*) AS n FROM mail_draft_revisions").get().n, 1);
        assert.equal(staging.prepare("SELECT COUNT(*) AS n FROM mail_approval_requests").get().n, 1);
        const operation = staging.prepare("SELECT kind, action, status FROM workspace_operations WHERE request_key IS NOT NULL").all();
        assert.ok(operation.some((row) => row.kind === "draft_write"), `a mail_draft_* idempotency row must map to draft_write: ${JSON.stringify(operation)}`);
      } finally {
        staging.close();
      }
      assert.equal(built.imported.manifest.schema.table_count, 51);
    } finally {
      ctx.close();
    }
  });

  it("reads a migrated document through the reader contract instead of echoing the stored origin", async () => {
    const ctx = createLegacySource({ label: "t32-read" });
    try {
      seedReal117(ctx);
      const built = await chainToStaging(ctx);
      const staging = openStaging(built.imported.staging_path);
      try {
        // The migration keeps its legacy bookkeeping in the same
        // `state_json.origin` object it uses for the archive hashes.
        const stored = JSON.parse(
          staging.prepare("SELECT state_json FROM knowledge_revisions WHERE revision_id = 'kr_1'").get().state_json,
        );
        assert.ok(stored.origin.legacy_entry_id, "the fixture has to carry the bookkeeping this test is about");
        assert.ok(
          Object.keys(stored.origin).some((key) => !READ_CONTRACT_ORIGIN_FIELDS.has(key)),
          `stored origin must hold fields outside the read contract: ${Object.keys(stored.origin).join(",")}`,
        );

        // A document read has to satisfy read-result.schema.json; passing the
        // stored origin straight through answered a shape no caller may receive
        // and turned every migrated document read into COMMAND_FAILED, which is
        // what the WebUI showed as 「无法读取知识」.
        const read = createReadService({ db: staging }).read({
          principal: createLocalCliPrincipal(),
          scope_id: "personal",
          items: [{ entry_id: "ke_1", view: "document" }],
        });
        assert.doesNotThrow(
          () => assertKnowledgeOutput("knowledge_read", read),
          "a migrated document read must satisfy read-result.schema.json",
        );
        const item = read.items[0];
        assert.equal(item.view, "document");
        for (const key of Object.keys(item.state.origin)) {
          assert.ok(READ_CONTRACT_ORIGIN_FIELDS.has(key), `${key} is not part of the read contract's origin`);
        }
        assert.equal(item.state.origin.legacy_entry_id, undefined);
        assert.equal(item.state.origin.migration, undefined);
      } finally {
        staging.close();
      }
    } finally {
      ctx.close();
    }
  });

  it("answers a revision that holds more than one contract-shaped reply can carry", async () => {
    const ctx = createLegacySource({ label: "t32-oversized" });
    try {
      seedReal117(ctx);
      const built = await chainToStaging(ctx);
      const staging = openStaging(built.imported.staging_path);
      try {
        // Legal in storage on purpose: the import does not apply the new-write
        // limits to historical content, so 260 blocks and 150 citations are a
        // shape a real 1.17.x entry can arrive in.
        const stored = JSON.parse(
          staging.prepare("SELECT document_json FROM knowledge_revisions WHERE revision_id = 'kr_1'").get().document_json,
        );
        const block = stored.blocks[0];
        const blocks = Array.from({ length: 260 }, (_, index) => ({
          ...block,
          id: `bk_oversized_${index}`,
          text: index === 0 ? "长".repeat(40000) : block.text,
          citation_ids: [],
        }));
        const citations = Array.from({ length: 150 }, (_, index) => ({
          id: `cite_oversized_${index}`,
          source_version_id: "sv_1",
          excerpt: index === 0 ? "e".repeat(5000) : "片段",
        }));
        const entryId = insertDerivedRevision(staging, {
          sourceRevisionId: "kr_1",
          entryId: "ke_1",
          revisionId: "kr_oversized",
          document: { schema_version: 1, blocks },
          citations,
        });

        const read = createReadService({ db: staging }).read({
          principal: createLocalCliPrincipal(),
          scope_id: "personal",
          items: [{ entry_id: entryId, view: "document" }],
        });
        assert.doesNotThrow(
          () => assertKnowledgeOutput("knowledge_read", read),
          "an oversized stored revision still has to be answered inside the contract",
        );
        const item = read.items[0];
        assert.equal(item.view, "document");
        assert.equal(item.document.blocks.length, 200, "the block page is the contract maximum");
        assert.equal(item.citations.length, 100, "the citation list is the contract maximum");
        assert.equal(item.truncated, true);
        const warnings = item.warnings.join("\n");
        assert.match(warnings, /60 more block\(s\)/);
        assert.match(warnings, /50 citation\(s\) are not shown/);
        assert.match(warnings, /shortened for this view/);
      } finally {
        staging.close();
      }
    } finally {
      ctx.close();
    }
  });

  it("refuses a staging file whose knowledge the shipped reader cannot answer", async () => {
    const ctx = createLegacySource({ label: "t32-unreadable" });
    try {
      seedReal117(ctx);
      const built = await chainToStaging(ctx);
      const staging = openStaging(built.imported.staging_path);
      try {
        const clean = readContractCheck(staging);
        assert.equal(clean.ok, true, JSON.stringify(clean.detail));

        // A kind outside the document contract survives every digest and every
        // table count; the reader is what has to notice it.
        const document = JSON.parse(
          staging.prepare("SELECT document_json FROM knowledge_revisions WHERE revision_id = 'kr_1'").get().document_json,
        );
        document.blocks[0].kind = "unsupported_kind";
        const entryId = insertDerivedRevision(staging, {
          sourceRevisionId: "kr_1",
          entryId: "ke_1",
          revisionId: "kr_unreadable",
          document,
        });

        const broken = readContractCheck(staging);
        assert.equal(broken.ok, false, "an entry the reader cannot answer must fail the check");
        assert.ok(
          broken.detail.failures.some((failure) => failure.entry_id === entryId),
          `the failing entry has to be named: ${JSON.stringify(broken.detail)}`,
        );
      } finally {
        staging.close();
      }
    } finally {
      ctx.close();
    }
  });
});
