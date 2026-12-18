/**
 * Phase E, first half: reconcile every source row against the new database.
 *
 * The import already checked itself once, and that check is not repeated here.
 * What this module asks is a different question: given the export, the
 * transformed rows and the staging file as three separate artifacts, does a
 * third computation that trusts none of their summaries arrive at the same
 * answer? Everything it compares is re-derived from the files and the database,
 * so a row that was deleted after the import -- or a load that quietly dropped
 * one -- shows up as a hash mismatch rather than as a disagreeing manifest.
 *
 * Five things are checked beyond the row digests, because they are the failures
 * a hash cannot see:
 *
 * - A retired table that came back. Counting 51 tables is not enough if one of
 *   the 51 is a legacy table that survived and pushed a real one out.
 * - A revision head that does not resolve to a revision of the same entry.
 *   The digests would still match; the entry would simply be unreadable.
 * - A citation pointing at a source version that is not in the database.
 * - A managed object whose bytes no longer hash to what its row recorded.
 * - Knowledge that was archived instead of imported. A staging file full of
 *   audit rows and no effective knowledge is a successful load, not a
 *   successful migration, and accepting it is the quiet way to lose the
 *   knowledge base while reporting that nothing was dropped.
 *
 * Every check is a named result with its own evidence; `blocking_errors` is
 * empty only when all of them pass, and `acceptance_hash` is a digest over the
 * normalized results so a later phase can be bound to this exact verification.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createDatabase } from "../db/driver.js";
import { assertKnowledgeOutput } from "../knowledge/contracts.js";
import { LOCAL_SCOPE_ID, createLocalCliPrincipal } from "../knowledge/policy.js";
import { createReadService } from "../knowledge/read.js";
import { createCursorService } from "../knowledge/cursor.js";
import {
  SCHEMA_V2_TABLE_COUNT,
  readSchemaState,
  v2TableCounts,
  verifySchemaV2,
} from "../db/schema-v2.js";
import { TOKENIZER_VERSION } from "../knowledge/tokenizer.js";
import { verifyKnowledgeIndex } from "./index.js";
import {
  ARCHIVED_CORE_TABLES,
  IMPORT_MANIFEST_FILE,
  STAGING_FILE,
  TARGET_TABLE_ORDER,
  columnsOf,
  firstDifference,
  readRecordsArray,
  recordsHash,
  storedHash,
  tableExists,
} from "./import.js";
import { atomicWriteJson } from "./journal.js";
import { AUXILIARY_DISPOSITIONS, CORE_TABLES, DOMAIN_DISPOSITIONS } from "./mappers/index.js";
import { MigrationError } from "./errors.js";
import { RECONCILIATION_FILE, TRANSFORM_MANIFEST_FILE } from "./transform.js";

export const MIGRATION_REPORT_FILE = "migration-report.json";

/** The only dispositions a reconciled source row may carry. */
export const ALLOWED_DISPOSITIONS = Object.freeze([
  "imported",
  "archived",
  "rebuilt",
  "explicitly_retired",
]);

/**
 * Legacy table names that must not exist in a V2 database.
 *
 * Four of the 38 legacy names are reused by the new schema on purpose
 * (`knowledge_entries`, `knowledge_revisions`, `workspace_resources`,
 * `workspace_events`), so "the table exists" is only a resurrection when the
 * name is one the reuse list does not own.
 */
export const RETIRED_TABLE_NAMES = Object.freeze(
  Object.keys(DOMAIN_DISPOSITIONS).filter((table) => !TARGET_TABLE_ORDER.includes(table)),
);

/** The seven tables the transform produced, by target file name. */
const TARGET_TABLES = Object.freeze([...TARGET_TABLE_ORDER]);

function sha256(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function sha256File(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return `sha256:${digest.digest("hex")}`;
}

function readJson(path, reason) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${reason}: ${path} (${error?.code ?? "malformed"})`);
  }
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * A check collects its own result and, when it fails, the blocker that stops
 * the migration. Returning the blocker rather than throwing keeps the report
 * complete: an operator should see every failing check in one pass, not fix
 * them one run at a time.
 */
function createCheckLog() {
  const checks = [];
  const blockers = [];
  const record = (id, ok, detail = {}, blocker = null) => {
    checks.push({ id, ok, ...detail });
    if (!ok && blocker) blockers.push({ check: id, ...blocker });
    return ok;
  };
  return { checks, blockers, record };
}

/** The reconciliation lines the transform produced, keyed for duplicate detection. */
async function readReconciliation(path) {
  const rows = await readRecordsArray(path);
  return rows;
}

function keyOf(line) {
  return `${line.source_table}\u0000${JSON.stringify(line.source_pk ?? null)}`;
}

/**
 * Compare one table's expected rows with what the database holds, using the
 * importer's own tuple digest so both sides are the same function of the data.
 */
function compareTable(db, table, expectedRows, { ignoreColumns = [] } = {}) {
  const columns = columnsOf(db, table).filter((column) => !ignoreColumns.includes(column));
  const expected = recordsHash(table, expectedRows, columns);
  const actual = storedHash(db, table, columns);
  const ok = expected.hash === actual.hash && expected.rows === actual.rows;
  return {
    table,
    rows: actual.rows,
    ok,
    first_difference: ok ? null : firstDifference(expected, actual),
  };
}

/**
 * Read every migrated entry the way a person opens it.
 *
 * Every digest above can agree while the delivered knowledge is unreadable:
 * a stored `state_json.origin` outside the closed state schema, a document
 * past the block limit, a citation past the excerpt limit, a selector with a
 * key the stored-citation contract does not name. Those are invisible to a
 * row hash, and a 1.17.x user meets them as 「无法读取知识」 on a database the
 * migration reported as verified. So acceptance runs the shipped reader over
 * every entry and holds its answer to the same contract the WebUI, CLI and MCP
 * hold it to; the migration fails closed rather than activating knowledge
 * nobody can open.
 */
export function readContractCheck(db, {
  readServiceFactory = createReadService,
  cursorService = null,
} = {}) {
  const entries = db.prepare(`
    SELECT entry_id, scope_id, current_revision_id
    FROM knowledge_entries ORDER BY entry_id`).all();
  const document = db.prepare(`
    SELECT document_json FROM knowledge_revisions
    WHERE entry_id = ? AND revision_id = ?`);
  const readable = entries.filter((row) => row.scope_id === LOCAL_SCOPE_ID);
  // This key signs only temporary acceptance cursors, never user cursors.
  const cursors = cursorService ?? createCursorService({
    db, secret: "zymail-upgrade-read-acceptance-only",
  });
  const read = readServiceFactory({ db, cursors });
  const principal = createLocalCliPrincipal();
  const failures = [];
  let pages = 0;
  let blocksChecked = 0;
  let shortenedBlocks = 0;
  let fullTextDisplayed = true;
  const fail = (row, page, reason, code) => {
    failures.push({ entry_id: row.entry_id, page, reason, code });
  };
  for (const row of entries) {
    if (row.scope_id !== LOCAL_SCOPE_ID) {
      fail(row, 1, "unsupported_scope", "SCOPE_NOT_SUPPORTED");
      continue;
    }
    let stored;
    try {
      stored = JSON.parse(document.get(row.entry_id, row.current_revision_id)?.document_json);
      if (!stored || stored.schema_version !== 1 || !Array.isArray(stored.blocks)) {
        throw new Error("invalid document shape");
      }
    } catch {
      fail(row, 1, "stored_document", "DOCUMENT_INVALID");
      continue;
    }
    let offset = 0;
    let cursor;
    let page = 0;
    while (true) {
      page += 1;
      pages += 1;
      let answer;
      try {
        answer = read.read({
          principal, scope_id: row.scope_id, max_chars: 60000,
          items: [{ entry_id: row.entry_id, view: "document", ...(cursor ? { cursor } : {}) }],
        });
        assertKnowledgeOutput("knowledge_read", answer);
      } catch {
        fail(row, page, "output_contract", "OUTPUT_INVALID");
        break;
      }
      const item = answer.items[0];
      if (answer.items.length !== 1 || item?.view !== "document") {
        fail(row, page, "not_readable", item?.error?.code ?? "NOT_A_DOCUMENT");
        break;
      }
      if (item.summary.entry_id !== row.entry_id ||
          item.current_revision_id !== row.current_revision_id) {
        fail(row, page, "revision_identity", "READ_IDENTITY_MISMATCH");
        break;
      }
      const blocks = item.document.blocks;
      const end = offset + blocks.length;
      if (end > stored.blocks.length || (end === offset && end < stored.blocks.length) ||
          blocks.some((block, i) => {
            const expected = stored.blocks[offset + i];
            return !expected || block.id !== expected.id || block.kind !== expected.kind ||
              typeof expected.text !== "string" || block.text !== expected.text.slice(0, 32768);
          })) {
        fail(row, page, "block_sequence", "DOCUMENT_PAGE_GAP");
        break;
      }
      const shortened = blocks.filter((block, i) => block.text !== stored.blocks[offset + i].text).length;
      if (shortened > 0 && !item.warnings.some((warning) =>
        warning.includes(`${shortened} block(s) exceeded 32768`) && warning.includes("full text"))) {
        fail(row, page, "missing_warning", "SHORTENING_NOT_DISCLOSED");
        break;
      }
      // The existing reader has no character-offset continuation. Keep its
      // warning and report that limit instead of claiming full text display.
      const overBudget = JSON.stringify(item.document).length > 60000;
      if (overBudget && !item.warnings.includes("The document was longer than the character budget.")) {
        fail(row, page, "missing_warning", "CHARACTER_BUDGET_NOT_DISCLOSED");
        break;
      }
      blocksChecked += blocks.length;
      shortenedBlocks += shortened;
      if (shortened > 0 || overBudget) fullTextDisplayed = false;
      if (end === stored.blocks.length) {
        if (item.next_cursor) fail(row, page, "cursor_progress", "UNEXPECTED_DOCUMENT_CURSOR");
        break;
      }
      try {
        const next = cursors.parse(item.next_cursor, {
          bindings: {
            scope_id: row.scope_id, purpose: "document",
            query_fingerprint: row.entry_id, principal_id: principal.principal_id,
            policy_id: null,
          },
        }).p?.blocks;
        if (!Number.isSafeInteger(next) || next !== end || next <= offset) {
          throw new Error("cursor does not match the page boundary");
        }
      } catch {
        fail(row, page, "cursor_progress", "DOCUMENT_CURSOR_INVALID");
        break;
      }
      offset = end;
      cursor = item.next_cursor;
    }
  }
  return {
    ok: failures.length === 0,
    detail: {
      entries: entries.length,
      checked: readable.length,
      other_scopes: entries.length - readable.length,
      failures: failures.slice(0, 10),
      failed_entries: failures.length,
      pages,
      blocks_checked: blocksChecked,
      shortened_blocks: shortenedBlocks,
      full_text_displayed: failures.length === 0 && fullTextDisplayed,
    },
  };
}

/**
 * Reconcile the imported database against the export and the transformed rows.
 *
 * `object_root` is the managed object root the rows' `object_key`s are relative
 * to. When object-backed resources exist and no root is given the check fails
 * closed: "could not verify" is not the same as "verified".
 */
export async function verifyMigration({
  staging_path,
  import_dir = null,
  transform_dir,
  export_dir,
  object_root = null,
  migration_id = null,
  clock = () => new Date(),
} = {}) {
  if (typeof staging_path !== "string" || staging_path === "") {
    throw new TypeError("verifyMigration needs a staging database path");
  }
  if (typeof transform_dir !== "string" || transform_dir === "") {
    throw new TypeError("verifyMigration needs the transform directory");
  }
  if (typeof export_dir !== "string" || export_dir === "") {
    throw new TypeError("verifyMigration needs the export directory");
  }

  const directory = import_dir ?? resolve(staging_path, "..");
  const manifest = readJson(resolve(directory, IMPORT_MANIFEST_FILE), "import_manifest_missing");
  const transformManifest = readJson(resolve(transform_dir, TRANSFORM_MANIFEST_FILE), "transform_manifest_missing");
  const exportManifest = readJson(resolve(export_dir, "raw", "manifest.json"), "export_manifest_missing");
  const rawDir = resolve(export_dir, "raw");
  const targetDir = resolve(transform_dir, "target");

  const { checks, blockers, record } = createCheckLog();

  // ---- the file itself ----------------------------------------------------
  const stagingPresent = existsSync(staging_path);
  if (!stagingPresent) {
    record("staging_file", false, { path: STAGING_FILE, sha256: null },
      { code: "RECONCILIATION_FAILED", details: { reason: "staging_missing", path: staging_path } });
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the staging database is not present", { staging_path });
  }
  const stagingSha = await sha256File(staging_path);
  const expectedSha = manifest.staging?.sha256 ?? null;

  const db = createDatabase(staging_path, { readonly: true });
  try {
    // ---- the index the migration rebuilt ----------------------------------
    // The index runs *after* the import, so it legitimately rewrites the file:
    // every entry carries the tokenizer stamp and the terms are rebuilt. The
    // import manifest's hash therefore describes the pre-index file, and the
    // file check below leans on the index having verified rather than on an
    // equality that could never hold.
    const indexCheck = verifyKnowledgeIndex({ db });
    const unstamped = db.prepare(
      "SELECT COUNT(*) AS total FROM knowledge_entries WHERE index_version <> ?",
    ).get(TOKENIZER_VERSION).total;
    const indexOk = indexCheck.ok === true && Number(unstamped) === 0;
    record("index_state", indexOk, {
      tokenizer_version: TOKENIZER_VERSION,
      entries: db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total,
      unstamped: Number(unstamped),
      stale_terms: indexCheck.stale_terms?.length ?? 0,
      unsearchable_terms: indexCheck.unsearchable_terms ?? 0,
    }, {
      code: "RECONCILIATION_FAILED",
      details: { reason: "index_not_rebuilt", unstamped: Number(unstamped), stale_terms: indexCheck.stale_terms ?? [] },
    });

    record("staging_file", stagingSha === expectedSha || indexOk,
      { path: STAGING_FILE, sha256: stagingSha, manifest_sha256: expectedSha, index_rebuilt: indexOk },
      { code: "RECONCILIATION_FAILED", details: { reason: "staging_hash_mismatch", expected: expectedSha, actual: stagingSha } });

    // ---- the knowledge a person actually opens ----------------------------
    // Hashes cannot see a shape the shipped reader refuses to answer; this
    // check runs the real reader over every migrated entry.
    const readCheck = readContractCheck(db);
    record("read_contract", readCheck.ok, readCheck.detail, {
      code: "RECONCILIATION_FAILED",
      details: { reason: "read_contract_violated", ...readCheck.detail },
    });

    // ---- schema identity --------------------------------------------------
    const schemaState = readSchemaState(db);
    const schemaCheck = verifySchemaV2(db);
    // The baseline bucket, not every table in the file: the mail index and the
    // runtime auxiliaries (`oab_contacts`) have their own lifetimes and are
    // reported beside the count rather than inside it.
    const tableCounts = v2TableCounts(db);
    const tables = tableCounts.baseline.length;
    const schemaOk = schemaState.state === "v2"
      && schemaState.epoch === 2
      && schemaCheck.ok === true
      && tables === SCHEMA_V2_TABLE_COUNT;
    record("schema_epoch", schemaOk, {
      state: schemaState.state,
      epoch: schemaState.epoch,
      tables,
      expected_tables: SCHEMA_V2_TABLE_COUNT,
      auxiliary_tables: tableCounts.auxiliary,
      derived_index_tables: tableCounts.derived_index,
      problems: schemaCheck.problems,
    }, { code: "RECONCILIATION_FAILED", details: { reason: "schema_not_v2", state: schemaState.state, tables } });

    // ---- no legacy table came back ----------------------------------------
    const resurrected = RETIRED_TABLE_NAMES.filter((table) => tableExists(db, table));
    record("retired_tables_absent", resurrected.length === 0, { resurrected },
      { code: "TABLE_RESURRECTED", details: { tables: resurrected } });

    // ---- the reconciliation ledger itself ---------------------------------
    const reconciliationPath = resolve(transform_dir, RECONCILIATION_FILE);
    const reconciliation = await readReconciliation(reconciliationPath);
    const seen = new Set();
    const duplicates = [];
    const badDispositions = [];
    const unknownTables = [];
    for (const line of reconciliation) {
      const key = keyOf(line);
      if (seen.has(key)) duplicates.push({ source_table: line.source_table, source_pk: line.source_pk });
      seen.add(key);
      if (!ALLOWED_DISPOSITIONS.includes(line.disposition)) {
        badDispositions.push({ source_table: line.source_table, disposition: line.disposition });
      }
      if (!Object.hasOwn(DOMAIN_DISPOSITIONS, line.source_table)
        && !Object.hasOwn(AUXILIARY_DISPOSITIONS, line.source_table)
        && !CORE_TABLES.includes(line.source_table)
        && line.source_table !== "attachments") {
        unknownTables.push(line.source_table);
      }
    }
    const declaredRows = transformManifest.reconciliation?.rows ?? null;
    const reconciliationOk = duplicates.length === 0
      && badDispositions.length === 0
      && unknownTables.length === 0
      && (declaredRows === null || declaredRows === reconciliation.length)
      && seen.size === reconciliation.length;
    record("reconciliation_ledger", reconciliationOk, {
      rows: reconciliation.length,
      declared_rows: declaredRows,
      duplicates: duplicates.length,
      bad_dispositions: badDispositions.length,
      unknown_tables: [...new Set(unknownTables)],
    }, {
      code: "RECONCILIATION_FAILED",
      details: {
        reason: duplicates.length > 0 ? "duplicate_disposition" : badDispositions.length > 0 ? "unknown_disposition" : "ledger_incomplete",
        duplicates: duplicates.slice(0, 5),
        bad_dispositions: badDispositions.slice(0, 5),
        unknown_tables: [...new Set(unknownTables)],
      },
    });

    // ---- every "imported" target actually exists --------------------------
    const missingTargets = [];
    for (const line of reconciliation) {
      if (line.disposition !== "imported") continue;
      for (const target of line.targets ?? []) {
        if (!target || typeof target.table !== "string" || target.id === null || target.id === undefined) continue;
        if (!tableExists(db, target.table)) {
          missingTargets.push({ source_table: line.source_table, source_pk: line.source_pk, target });
          continue;
        }
        const hit = targetIdLookup(db, target.table, target.id);
        if (!hit) missingTargets.push({ source_table: line.source_table, source_pk: line.source_pk, target });
      }
    }
    record("reconciliation_targets", missingTargets.length === 0, { missing: missingTargets.length },
      { code: "RECONCILIATION_FAILED", details: { reason: "target_row_missing", missing: missingTargets.slice(0, 5) } });

    // ---- row digests, re-derived from the files ---------------------------
    const tableComparisons = [];
    for (const table of TARGET_TABLES) {
      const rows = await readRecordsArray(resolve(targetDir, `${table}.ndjson`));
      // `index_version` is the one column the index step is supposed to move;
      // its truth is asserted by `index_state`, so the row digest compares the
      // entry as the transform wrote it.
      tableComparisons.push(compareTable(db, table, rows,
        table === "knowledge_entries" ? { ignoreColumns: ["index_version"] } : {}));
    }
    const coreTables = (exportManifest.tables ?? [])
      .map((entry) => entry.table)
      .filter((table) => table !== "attachments"
        && !ARCHIVED_CORE_TABLES.includes(table)
        && !Object.hasOwn(DOMAIN_DISPOSITIONS, table));
    for (const table of coreTables) {
      const rows = await readRecordsArray(resolve(rawDir, `${table}.ndjson`));
      tableComparisons.push(compareTable(db, table, rows));
    }
    const failedTables = tableComparisons.filter((entry) => !entry.ok);
    record("row_digests", failedTables.length === 0, {
      compared: tableComparisons.length,
      failed: failedTables.length,
    }, {
      code: "CORE_HASH_MISMATCH",
      details: { reason: "row_digest_mismatch", tables: failedTables.slice(0, 5) },
    });

    // ---- revision heads and citation edges --------------------------------
    const headProblems = db.prepare(`
      SELECT e.entry_id, e.current_revision_id
        FROM knowledge_entries AS e
        LEFT JOIN knowledge_revisions AS r
          ON r.revision_id = e.current_revision_id AND r.entry_id = e.entry_id
       WHERE r.revision_id IS NULL
       ORDER BY e.entry_id
    `).all().map((row) => ({ entry_id: row.entry_id, current_revision_id: row.current_revision_id }));
    const orphanRevisions = db.prepare(`
      SELECT r.revision_id, r.entry_id
        FROM knowledge_revisions AS r
        LEFT JOIN knowledge_entries AS e ON e.entry_id = r.entry_id
       WHERE e.entry_id IS NULL
       ORDER BY r.revision_id
    `).all().map((row) => ({ revision_id: row.revision_id, entry_id: row.entry_id }));
    record("revision_heads", headProblems.length === 0 && orphanRevisions.length === 0, {
      unresolved_heads: headProblems.length,
      orphan_revisions: orphanRevisions.length,
    }, {
      code: "RECONCILIATION_FAILED",
      details: { reason: "revision_head_unresolved", heads: headProblems.slice(0, 5), orphan_revisions: orphanRevisions.slice(0, 5) },
    });

    const sourceIds = new Set(db.prepare("SELECT source_version_id FROM knowledge_sources").all().map((row) => row.source_version_id));
    const danglingCitations = [];
    for (const row of db.prepare("SELECT revision_id, citations_json FROM knowledge_revisions ORDER BY revision_id").all()) {
      for (const citation of parseJson(row.citations_json, []) ?? []) {
        if (!citation?.source_version_id || !sourceIds.has(citation.source_version_id)) {
          danglingCitations.push({ revision_id: row.revision_id, citation_id: citation?.id ?? null, source_version_id: citation?.source_version_id ?? null });
        }
      }
    }
    // `workspace_sources` is a legacy head table and does not exist in V2: the
    // transform folds it into `knowledge_sources`, where a derived version keeps
    // a pointer at its parent. That pointer is the surviving source edge.
    const sourceHeads = db.prepare(`
      SELECT source_version_id, parent_source_version_id
        FROM knowledge_sources
       WHERE parent_source_version_id IS NOT NULL
         AND parent_source_version_id NOT IN (SELECT source_version_id FROM knowledge_sources)
       ORDER BY source_version_id
    `).all().map((row) => ({ source_version_id: row.source_version_id, parent_source_version_id: row.parent_source_version_id }));
    record("source_edges", danglingCitations.length === 0 && sourceHeads.length === 0, {
      dangling_citations: danglingCitations.length,
      unresolved_source_heads: sourceHeads.length,
    }, {
      code: "RECONCILIATION_FAILED",
      details: { reason: "source_edge_unresolved", citations: danglingCitations.slice(0, 5), source_heads: sourceHeads.slice(0, 5) },
    });

    // ---- managed object bytes ---------------------------------------------
    const resourceRows = db.prepare(
      "SELECT resource_id, object_hash, object_key FROM workspace_resources WHERE storage_class = 'object' ORDER BY resource_id",
    ).all();
    const resourceProblems = [];
    for (const row of resourceRows) {
      if (!object_root) {
        resourceProblems.push({ resource_id: row.resource_id, reason: "object_root_not_provided" });
        continue;
      }
      const path = resolve(object_root, row.object_key ?? "");
      if (!row.object_key || !existsSync(path)) {
        resourceProblems.push({ resource_id: row.resource_id, reason: "object_missing", object_key: row.object_key ?? null });
        continue;
      }
      const actual = await sha256File(path);
      if (actual !== row.object_hash) {
        resourceProblems.push({ resource_id: row.resource_id, reason: "object_hash_mismatch", expected: row.object_hash, actual });
      }
    }
    record("resource_hashes", resourceProblems.length === 0, { checked: resourceRows.length, failed: resourceProblems.length },
      { code: "RESOURCE_HASH_MISMATCH", details: { resources: resourceProblems.slice(0, 5) } });

    // ---- unfinished work is classified, not resumed ------------------------
    const operationRows = db.prepare(
      "SELECT operation_id, kind, status, effect_state FROM workspace_operations ORDER BY operation_id",
    ).all();
    const unknownEffects = operationRows.filter((row) => row.effect_state === "unknown" || row.status === "needs_action");
    const resumableIndexJobs = operationRows.filter((row) => row.kind === "legacy_pending" && ["pending", "running"].includes(row.status));
    const jobLines = reconciliation.filter((line) => line.source_table === "workspace_jobs");
    const classifiedJobs = jobLines.filter((line) => (line.semantic_checks ?? []).some((check) => String(check).startsWith("job_kind:")));
    // An unknown external effect is not a blocker -- it is a fact the operator
    // has to see. What would be a blocker is a legacy job that no mapper
    // classified, or an index worker the migration quietly left runnable.
    const classificationOk = classifiedJobs.length === jobLines.length && resumableIndexJobs.length === 0;
    record("unfinished_work", classificationOk, {
      operations: operationRows.length,
      unknown_effects: unknownEffects.length,
      unknown_effect_ids: unknownEffects.map((row) => row.operation_id),
      legacy_jobs: jobLines.length,
      classified_legacy_jobs: classifiedJobs.length,
    }, {
      code: "RECONCILIATION_FAILED",
      details: {
        reason: "job_kind_unclassified",
        unclassified_jobs: jobLines.length - classifiedJobs.length,
        resumable_index_jobs: resumableIndexJobs.slice(0, 5),
      },
    });

    // ---- knowledge that was archived is not knowledge that was imported ----
    const knowledgeSourceRows = reconciliation.filter((line) => (
      ["knowledge_entries", "knowledge_revisions", "knowledge_candidates"].includes(line.source_table)
      && line.disposition !== "explicitly_retired"
    ));
    const effectiveKnowledge = db.prepare(`
      SELECT COUNT(*) AS total
        FROM knowledge_entries AS e
        JOIN knowledge_revisions AS r
          ON r.revision_id = e.current_revision_id AND r.entry_id = e.entry_id
       WHERE e.status = 'active'
    `).get().total;
    const knowledgeOk = knowledgeSourceRows.length === 0 || effectiveKnowledge > 0;
    record("effective_knowledge", knowledgeOk, {
      source_knowledge_rows: knowledgeSourceRows.length,
      active_entries: effectiveKnowledge,
    }, {
      code: "KNOWLEDGE_NOT_IMPORTED",
      details: { reason: "only_archived_knowledge", source_knowledge_rows: knowledgeSourceRows.length },
    });

    // ---- the counter the load moved, restored to the exported value --------
    // The row digest above already covers these tables, but the counter is the
    // one value the load provably moves by itself, so it is named separately:
    // "the triggers bumped it and the restore put it back" is a claim the
    // report should make explicitly rather than leave inside an aggregate.
    const restoredCounters = manifest.restored_counters ?? [];
    const counterProblems = [];
    for (const entry of restoredCounters) {
      const rows = await readRecordsArray(resolve(rawDir, `${entry.table}.ndjson`));
      const comparison = compareTable(db, entry.table, rows);
      if (!comparison.ok) counterProblems.push({ table: entry.table, first_difference: comparison.first_difference });
    }
    record("restored_counters", counterProblems.length === 0, { restored: restoredCounters.length, failed: counterProblems.length },
      { code: "CORE_HASH_MISMATCH", details: { reason: "counter_not_restored", counters: counterProblems.slice(0, 5) } });
  } finally {
    db.close();
  }

  const createdAt = (() => {
    const value = typeof clock === "function" ? clock() : clock;
    return (value instanceof Date ? value : new Date(value)).toISOString();
  })();
  const ok = blockers.length === 0;
  const normalized = {
    migration_id,
    staging_sha256: stagingSha,
    staging_tables: tablesFrom(checks),
    checks: checks.map((check) => ({ id: check.id, ok: check.ok })),
    blocking_codes: blockers.map((blocker) => blocker.code).sort(),
  };
  const acceptanceHash = sha256(JSON.stringify(normalized));
  const report = {
    schema_version: 1,
    report_id: `mrep_${acceptanceHash.slice(7, 19)}`,
    created_at: createdAt,
    migration_id,
    staging: { file: STAGING_FILE, sha256: stagingSha, tables: tablesFrom(checks) },
    source: {
      export_hash: exportManifest.export_hash ?? null,
      transform_hash: transformManifest.transform_hash ?? null,
      import_hash: manifest.import_hash ?? null,
      source_rows: transformManifest.counts?.reconciled_rows ?? null,
    },
    checks,
    blocking_errors: blockers,
    acceptance: { ok, acceptance_hash: acceptanceHash },
  };
  const reportPath = resolve(directory, MIGRATION_REPORT_FILE);
  const reportHash = atomicWriteJson(reportPath, report);
  return Object.freeze({
    ok,
    report_path: reportPath,
    report_hash: reportHash,
    acceptance_hash: acceptanceHash,
    checks,
    blocking_errors: blockers,
    report,
  });
}

function tablesFrom(checks) {
  return checks.find((check) => check.id === "schema_epoch")?.tables ?? null;
}

/** Look one target row up by the primary key the mapper declared. */
function targetIdLookup(db, table, id) {
  const columns = columnsOf(db, table);
  const key = columns.includes("entry_id") && table === "knowledge_entries" ? "entry_id"
    : columns.includes("revision_id") && table === "knowledge_revisions" ? "revision_id"
      : columns.includes("source_version_id") && table === "knowledge_sources" ? "source_version_id"
        : columns.includes("resource_id") && table === "workspace_resources" ? "resource_id"
          : columns.includes("operation_id") && table === "workspace_operations" ? "operation_id"
            : columns.includes("event_id") && table === "workspace_events" ? "event_id"
              : columns.includes("id") ? "id" : null;
  if (!key) return null;
  return db.prepare(`SELECT 1 AS present FROM "${table}" WHERE "${key}" = ?`).get(id) ?? null;
}
