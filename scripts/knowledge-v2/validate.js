#!/usr/bin/env node
/**
 * The release gate for the storage claim: seven knowledge tables, 51 ordinary
 * tables, and none of the 34 retired names.
 *
 * Counting once at install time answers the wrong question. The failure this
 * gate exists for is a table that appears *later*: a lazy initialiser that
 * rebuilds an FTS index, a reader that creates a metadata table on first use,
 * a companion table that comes back with a feature nobody remembers wiring.
 * So the count is taken before and after the real entry points run -- search,
 * export, context, attachment read and doctor -- and every table that exists
 * has to be either one of the 51, or one of the mail FTS tables, which are a
 * separate index with their own lifetime.
 *
 * Unknown tables fail rather than being ignored. Counting to 51 proves
 * nothing if one of the 51 is a resurrection that pushed a real table out.
 *
 * The runtime auxiliaries (`oab_contacts`) sit outside the baseline the same
 * way the mail index does. A migrated database carries the directory cache it
 * already synced, and a fresh install has no such table until the first sync,
 * so neither state is a count failure: they are reported apart from the 51.
 *
 * The three questions are deliberately separate gates in the plan (table
 * count, foreign keys, data reconciliation, source references, entry points);
 * this command is the first and third only, and says so in its report.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createDatabase } from "../../src/db/driver.js";
import { createSearchIndexSchema, initSchema, rebuildEmailsFts } from "../../src/db/index.js";
import {
  KNOWLEDGE_V2_TABLES,
  MAIL_FTS_TABLE,
  SCHEMA_V2_TABLE_COUNT,
  appliedV2IncrementalTables,
  isAuxiliaryTable,
  readSchemaState,
  verifySchemaV2,
} from "../../src/db/schema-v2.js";
import { RETIRED_TABLE_NAMES } from "../../src/migration-v2/verify.js";
import { createExportService } from "../../src/knowledge/export.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createResourceService } from "../../src/knowledge/resources.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { createObjectStore } from "../../src/workspace/object-store.js";
import { createAgentContextService } from "../../src/workspace/agent-context.js";
import { createKnowledgeInjection } from "../../src/workspace/knowledge-injection.js";
import { runDoctorChecks } from "../../src/doctor/index.js";

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const KNOWLEDGE_TABLE_SET = new Set(KNOWLEDGE_V2_TABLES);
const RETIRED_SET = new Set(RETIRED_TABLE_NAMES);

function ordinaryTables(db) {
  return db.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((row) => row.name);
}

function virtualTables(db) {
  return db.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND sql IS NOT NULL AND UPPER(sql) LIKE '%VIRTUAL TABLE%' ORDER BY name",
  ).all().map((row) => row.name);
}

export function inspectTables(db) {
  const names = ordinaryTables(db);
  const mailFts = names.filter((name) => MAIL_FTS_TABLE.test(name));
  const auxiliary = names.filter((name) => isAuxiliaryTable(name));
  const incrementalSet = appliedV2IncrementalTables(db);
  const incremental = names.filter((name) => incrementalSet.has(name));
  const baseline = names.filter((name) => !MAIL_FTS_TABLE.test(name) && !isAuxiliaryTable(name) && !incrementalSet.has(name));
  const retiredPresent = names.filter((name) => RETIRED_SET.has(name));
  // A retired name is reported by `retired_present`, which is the clearer
  // failure; keeping it out of `unknown` means each list names one problem.
  const unknown = baseline.filter((name) => !KNOWLEDGE_TABLE_SET.has(name)
    && !CORE_BASELINE.has(name)
    && !RETIRED_SET.has(name));
  const missingKnowledge = KNOWLEDGE_V2_TABLES.filter((table) => !names.includes(table));
  return {
    names,
    mail_fts: mailFts,
    auxiliary,
    incremental,
    baseline_count: baseline.length,
    expected_baseline: SCHEMA_V2_TABLE_COUNT,
    knowledge_tables: KNOWLEDGE_V2_TABLES.filter((table) => names.includes(table)),
    missing_knowledge: missingKnowledge,
    retired_present: retiredPresent,
    unknown,
    virtual: virtualTables(db),
  };
}

// Imported lazily on purpose: `RETIRED_TABLE_NAMES` already pulls the mapper
// tables in, and this gate should not add another copy of the 44-name list
// that can drift from the one the importer counts.
let CORE_BASELINE = new Set();
async function loadCoreBaseline() {
  const { CORE_TABLES } = await import("../../src/migration-v2/mappers/index.js");
  CORE_BASELINE = new Set([...CORE_TABLES, ...KNOWLEDGE_V2_TABLES]);
}

export function assertMoment(db, moment, checks, failures) {
  const seen = inspectTables(db);
  const state = readSchemaState(db);
  const verified = verifySchemaV2(db);
  const record = (id, ok, detail = {}) => {
    checks.push({ id: `${moment}:${id}`, ok, ...detail });
    if (!ok) failures.push(`${moment}:${id}`);
  };
  record("epoch", state.state === "v2" && state.epoch === 2, { schema_state: state.state, epoch: state.epoch });
  record("verify", verified.ok === true, { problems: verified.problems ?? [] });
  record("baseline_table_count", seen.baseline_count === SCHEMA_V2_TABLE_COUNT, {
    actual: seen.baseline_count,
    expected: SCHEMA_V2_TABLE_COUNT,
  });
  // Reported, never counted: a runtime cache may or may not exist, and either
  // state is valid, but it must not read as an unknown table.
  record("auxiliary_tables_known", seen.auxiliary.every((name) => isAuxiliaryTable(name)), {
    auxiliary: seen.auxiliary,
  });
  record("knowledge_tables_present", seen.missing_knowledge.length === 0, { missing: seen.missing_knowledge });
  record("retired_tables_absent", seen.retired_present.length === 0, { present: seen.retired_present });
  record("no_unknown_tables", seen.unknown.length === 0, { unknown: seen.unknown });
  record("no_unexpected_virtual_tables", seen.virtual.every((name) => MAIL_FTS_TABLE.test(name)), { virtual: seen.virtual });
  return seen;
}

/**
 * Run the real entry points over a real database and re-count after each one.
 *
 * Everything here is the product's own service or route-level service, not a
 * hand-rolled SQL stand-in: the failure being guarded against is a lazy
 * initialiser inside a service, and a stand-in would not contain it.
 */
export async function runKnowledgeValidation({ keepTemp = false } = {}) {
  await loadCoreBaseline();
  const root = mkdtempSync(resolve(tmpdir(), "zymail-knowledge-validate-"));
  const db = createDatabase(":memory:");
  const checks = [];
  const failures = [];
  const moments = {};
  const principal = createPrincipal({
    principal_id: "release-validator",
    kind: "human",
    scopes: ["personal"],
    capabilities: ["knowledge_read", "knowledge_write"],
    session: { authenticated: true },
    clearance: "restricted",
  });

  try {
    initSchema(db);
    moments.fresh = assertMoment(db, "fresh", checks, failures);

    const search = createSearchService({ db, index: createTermService({ db }) });
    const searched = search.search({ principal, scope_id: "personal", purpose: "browse", limit: 5 });
    if (searched.schema_version !== 2) failures.push("search:result_schema_version");
    moments.after_search = assertMoment(db, "after_search", checks, failures);

    const writeService = createWriteService({ db, randomBytes });
    const created = writeService.execute({
      principal,
      commands: [{
        request_id: "req_release_validate",
        scope_id: "personal",
        action: "create",
        title: "发布门禁夹具",
        claim: "用于证明导出路径只读七张知识表",
        document: {
          schema_version: 1,
          blocks: [{ id: "bk_1", kind: "paragraph", text: "导出正文", citation_ids: [] }],
        },
        citations: [],
        kind: "fact",
        sensitivity: "normal",
        capture_context: { mode: "explicit_agent" },
      }],
    }).results[0];
    if (created.outcome !== "created") failures.push(`export:no_entry:${created.error?.code ?? "unknown"}`);

    const exported = await createExportService({ db, randomBytes }).exportRevision({
      scope_id: "personal",
      principal_id: principal.principal_id,
      entry_id: created.entry_id,
      revision_id: created.revision_id,
      format: "markdown",
    });
    if (!exported.result?.content_hash) failures.push("export:no_content_hash");
    moments.after_export = assertMoment(db, "after_export", checks, failures);

    // Context: the one implementation a context pack, an agent's working
    // context and the daily digest all call.
    const injection = createKnowledgeInjection({ db });
    injection.inject({ principal, scope_id: "personal", entry_ids: [created.entry_id] });
    const agentContext = createAgentContextService({ db, accountKey: "release-validator" });
    agentContext.readKnowledge({ principal, scope_id: "personal", entry_ids: [created.entry_id] });
    moments.after_context = assertMoment(db, "after_context", checks, failures);

    // Attachment read: register real bytes and read the resource back.
    const objects = createObjectStore({ root: resolve(root, "objects"), tmpRoot: resolve(root, "tmp") });
    const resources = createResourceService({ db, objects, root: resolve(root, "files") });
    const stored = await resources.registerObject({
      input: Buffer.from("release validation attachment"),
      kind: "attachment",
      media_type: "text/plain",
      display_name: "validation.txt",
    });
    const inspected = await resources.inspect(stored.resource_id);
    if (inspected.available !== true) failures.push(`attachment:${inspected.status ?? "unknown"}`);
    moments.after_attachment = assertMoment(db, "after_attachment", checks, failures);

    const report = runDoctorChecks({ workspaceDb: db, browserReadyImpl: () => true });
    const store = report.checks.find((check) => check.id === "knowledge.store");
    if (store?.status !== "healthy" || store.details?.schema_state !== "v2") failures.push("doctor:knowledge_store");
    moments.after_doctor = assertMoment(db, "after_doctor", checks, failures);

    // The mail index is a separate index with its own lifetime. Building it is
    // the one thing allowed to add tables, and only its own family.
    createSearchIndexSchema(db);
    rebuildEmailsFts(db);
    moments.after_mail_fts = assertMoment(db, "after_mail_fts", checks, failures);
    if (moments.after_mail_fts.mail_fts.length === 0) failures.push("mail_fts:not_built");

    return {
      schema_version: 1,
      command: "node scripts/knowledge-v2/validate.js",
      ok: failures.length === 0,
      epoch: 2,
      counts: {
        baseline_tables: moments.after_mail_fts.baseline_count,
        expected_baseline_tables: SCHEMA_V2_TABLE_COUNT,
        knowledge_tables: moments.after_mail_fts.knowledge_tables.length,
        expected_knowledge_tables: KNOWLEDGE_V2_TABLES.length,
        retired_names_checked: RETIRED_TABLE_NAMES.length,
        mail_fts_tables: moments.after_mail_fts.mail_fts,
        auxiliary_tables: moments.after_mail_fts.auxiliary,
      },
      moments: Object.fromEntries(Object.entries(moments).map(([name, seen]) => [name, {
        baseline_count: seen.baseline_count,
        auxiliary: seen.auxiliary,
        retired_present: seen.retired_present,
        unknown: seen.unknown,
        virtual: seen.virtual,
      }])),
      checks,
      failures,
    };
  } finally {
    db.close();
    if (!keepTemp) rmSync(root, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const outIndex = argv.indexOf("--out");
  return { out: outIndex >= 0 ? argv[outIndex + 1] : null, json: argv.includes("--json") };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { out, json } = parseArgs(process.argv.slice(2));
  try {
    const report = await runKnowledgeValidation();
    if (out) {
      const { writeFileSync, mkdirSync } = await import("node:fs");
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(resolve(out), `${JSON.stringify(report, null, 2)}\n`);
    }
    if (json || !report.ok) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`knowledge V2 gate: ${report.counts.knowledge_tables}/${report.counts.expected_knowledge_tables} knowledge tables, `
        + `${report.counts.baseline_tables}/${report.counts.expected_baseline_tables} ordinary tables, `
        + `${report.counts.retired_names_checked} retired names absent, `
        + `${report.counts.mail_fts_tables.length} mail FTS tables whitelisted`);
    }
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      code: error?.code || "KNOWLEDGE_V2_VALIDATION_FAILED",
      message: String(error?.message || error),
    }, null, 2));
    process.exitCode = 1;
  }
}

/**
 * Read the epoch out of the database the installed product actually created.
 *
 * Kept beside the storage gate so the artifact check and the checkout check use
 * one schema reader. A build that packages an old schema or an old initialiser
 * fails here rather than on the user's machine.
 */
export function inspectInstalledEpoch(dbPath) {
  if (!existsSync(dbPath)) {
    throw new Error("KNOWLEDGE_V2_VALIDATION_FAILED: the installed product did not create its database");
  }
  const db = createDatabase(dbPath, { readonly: true });
  try {
    const state = readSchemaState(db);
    const verified = verifySchemaV2(db);
    const tables = new Set(db.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all().map((row) => row.name));
    const missing = KNOWLEDGE_V2_TABLES.filter((table) => !tables.has(table));
    return {
      state: state.state,
      epoch: state.epoch,
      ordinary_tables: verified.tables,
      mail_fts_tables: verified.mail_fts_tables?.length ?? 0,
      knowledge_tables: KNOWLEDGE_V2_TABLES.length - missing.length,
      missing,
      problems: verified.problems,
    };
  } finally {
    db.close();
  }
}
