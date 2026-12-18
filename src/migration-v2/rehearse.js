/**
 * Phase E, second half: run the real user journeys against the new database.
 *
 * A rehearsal that ran on mocks would prove that the mocks work. This one opens
 * a copy of the staging file, builds the same services the running application
 * builds -- search, read, sources, resources, writes, export, lifecycle -- and
 * drives them with real commands. The copy matters twice over: the verified
 * staging file must stay byte-identical so its hash keeps meaning something, and
 * a rehearsal that writes is supposed to write, since "repeating a request does
 * not create a second revision" is a claim about writes.
 *
 * Every journey is followed by a table count. If a lazy entry point recreated a
 * legacy table or an FTS shadow, the 51-table promise would already be false and
 * the rehearsal is where it is caught.
 *
 * External effects are refused rather than simulated. The rehearsal is given a
 * transport guard whose every method records the attempt and throws, and the
 * report states how many external writes were attempted -- the correct number is
 * zero. An unknown delivery state carried over from the legacy database is
 * surfaced as visible work, never as something to retry: the rehearsal does not
 * decide that an effect which may already have happened should happen again.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { createDatabase } from "../db/driver.js";
import {
  SCHEMA_V2_TABLE_COUNT,
  readSchemaState,
  v2TableCounts,
  verifySchemaV2,
} from "../db/schema-v2.js";
import { authorizeCapture } from "../knowledge/capture-policy.js";
import { createExportService } from "../knowledge/export.js";
import { describeContextLink } from "../knowledge/lifecycle.js";
import { createPrincipal } from "../knowledge/policy.js";
import { createReadService } from "../knowledge/read.js";
import { resourceReferences, resourceStatus } from "../knowledge/resources.js";
import { createSearchService } from "../knowledge/search.js";
import { decodeSourceKey, SOURCE_KEY_SELECT, versionsForSource } from "../knowledge/source-resolver.js";
import { createTermService } from "../knowledge/terms.js";
import { createWriteService } from "../knowledge/write.js";
import { MigrationError } from "./errors.js";
import { RETIRED_TABLE_NAMES } from "./verify.js";
import { tableExists } from "./import.js";
import { atomicWriteJson } from "./journal.js";

export const REHEARSAL_REPORT_FILE = "rehearsal-report.json";

/**
 * The count every "the schema did not move" claim is made against.
 *
 * It is the baseline bucket, not every table in the file: a migrated database
 * may hold the `oab_contacts` cache it carried across, and the mail index is a
 * derived index with its own lifetime. Counting those inside the 51 would make
 * the promise depend on whether a cache happened to exist.
 */
function baselineTableCount(db) {
  return v2TableCounts(db).baseline.length;
}

/** The journeys the Runbook names, in the order the report lists them. */
export const REHEARSAL_JOURNEYS = Object.freeze([
  "doctor",
  "search",
  "read",
  "source",
  "attachment",
  "draft_write",
  "context",
  "daily",
  "export_preview",
]);

/**
 * Every external method the rehearsal is allowed to know about. A call is an
 * attempt, and an attempt is the finding -- the guard never lets one through.
 */
export const TRANSPORT_METHODS = Object.freeze([
  "sendMail",
  "openBrowser",
  "fetch",
  "http",
  "notify",
  "upload",
  "send",
]);

/**
 * Wrap the transport the rehearsal is handed.
 *
 * Without one, every known method is a loud failure rather than a silent no-op:
 * a journey that reaches for the network must say so. With one, the call is
 * recorded and delegated to the injected stub -- the report then carries the
 * count, and the only acceptable count is zero.
 */
function createTransportGuard({ calls = [], transport = null } = {}) {
  const guard = {};
  for (const name of TRANSPORT_METHODS) {
    guard[name] = async (...args) => {
      calls.push({ method: name, args: args.length });
      if (typeof transport?.[name] === "function") return transport[name](...args);
      throw new MigrationError("REHEARSAL_EXTERNAL_WRITE", `the rehearsal attempted transport.${name}`, { method: name });
    };
  }
  return guard;
}

/** A deterministic reader principal: the rehearsal sees what the app sees. */
function rehearsalPrincipals(scopeId) {
  const reader = createPrincipal({
    principal_id: "rehearsal-human",
    kind: "human",
    scopes: [scopeId],
    capabilities: ["knowledge_read", "knowledge_write"],
    clearance: "restricted",
    session: { authenticated: true },
  });
  return { reader };
}

/**
 * Run the journeys against a copy of the staging database.
 *
 * Returns a report whose `blocking_errors` is empty only when every journey
 * completed. A journey that had nothing to exercise is reported as `skipped`
 * with its reason, which keeps "there was no data" visible instead of counting
 * as a pass.
 */
export async function rehearseMigration({
  staging_path,
  work_dir,
  scope_id = "personal",
  transport = null,
  clock = () => new Date(),
} = {}) {
  if (typeof staging_path !== "string" || staging_path === "" || !existsSync(staging_path)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the staging database is not present", { staging_path: staging_path ?? null });
  }
  if (typeof work_dir !== "string" || work_dir === "") {
    throw new TypeError("rehearseMigration needs a work directory");
  }

  const rehearsalDir = resolve(work_dir, "rehearsal");
  mkdirSync(rehearsalDir, { recursive: true });
  const copyPath = resolve(rehearsalDir, "staging.rehearsal.db");
  rmSync(copyPath, { force: true });
  rmSync(`${copyPath}-wal`, { force: true });
  rmSync(`${copyPath}-shm`, { force: true });
  copyFileSync(staging_path, copyPath);

  const transportCalls = [];
  const guard = createTransportGuard({ calls: transportCalls, transport });

  const db = createDatabase(copyPath);
  const journeys = [];
  const blockers = [];
  const { reader } = rehearsalPrincipals(scope_id);
  const at = (() => {
    const value = typeof clock === "function" ? clock() : clock;
    return value instanceof Date ? value : new Date(value);
  })();

  const tableCountBefore = baselineTableCount(db);
  const resurrectedBefore = RETIRED_TABLE_NAMES.filter((table) => tableExists(db, table));
  if (tableCountBefore !== SCHEMA_V2_TABLE_COUNT || resurrectedBefore.length > 0) {
    blockers.push({
      code: "TABLE_RESURRECTED",
      details: { reason: "rehearsal_copy_not_v2", tables: tableCountBefore, resurrected: resurrectedBefore },
    });
  }

  const cursors = null;
  const termIndex = createTermService({ db });
  const searchService = createSearchService({ db, index: termIndex, cursors, clock: () => at });
  const readService = createReadService({ db, cursors, clock: () => at });
  const writeService = createWriteService({ db, clock: () => at });
  const exportService = createExportService({ db, clock: () => at });

  const activeEntry = db.prepare(
    `SELECT e.entry_id, e.current_revision_id, e.sensitivity, r.title
       FROM knowledge_entries AS e
       JOIN knowledge_revisions AS r
         ON r.revision_id = e.current_revision_id AND r.entry_id = e.entry_id
      WHERE e.status = 'active'
      ORDER BY e.entry_id LIMIT 1`,
  ).get() ?? null;

  async function journey(name, run) {
    const tablesBefore = baselineTableCount(db);
    let outcome;
    try {
      outcome = await run();
    } catch (error) {
      const entry = {
        name,
        status: "failed",
        error: { code: error?.code ?? "REHEARSAL_FAILED", message: error?.message ?? String(error) },
        tables_before: tablesBefore,
        tables_after: baselineTableCount(db),
      };
      journeys.push(entry);
      blockers.push({ code: error?.code === "REHEARSAL_EXTERNAL_WRITE" ? "REHEARSAL_EXTERNAL_WRITE" : "REHEARSAL_FAILED", details: { journey: name, reason: error?.code ?? null } });
      return entry;
    }
    const tablesAfter = baselineTableCount(db);
    const resurrected = RETIRED_TABLE_NAMES.filter((table) => tableExists(db, table));
    const entry = {
      name,
      status: outcome?.skipped ? "skipped" : "ok",
      ...(outcome?.skipped ? { reason: outcome.reason } : outcome ?? {}),
      tables_before: tablesBefore,
      tables_after: tablesAfter,
    };
    if (tablesAfter !== SCHEMA_V2_TABLE_COUNT || resurrected.length > 0) {
      entry.status = "failed";
      blockers.push({ code: "TABLE_RESURRECTED", details: { journey: name, tables: tablesAfter, resurrected } });
    }
    journeys.push(entry);
    return entry;
  }

  try {
    await journey("doctor", () => {
      const schemaState = readSchemaState(db);
      const schemaCheck = verifySchemaV2(db);
      if (schemaState.state !== "v2" || schemaCheck.ok !== true) {
        throw new MigrationError("REHEARSAL_FAILED", "the rehearsal copy is not a valid V2 database", { state: schemaState.state, problems: schemaCheck.problems });
      }
      return { detail: { epoch: schemaState.epoch, tables: baselineTableCount(db) } };
    });

    await journey("search", () => {
      if (!activeEntry) return { skipped: true, reason: "no_active_entry" };
      const query = String(activeEntry.title ?? "").slice(0, 24) || "知识";
      const searched = searchService.search({ principal: reader, scope_id, query, purpose: "recall" });
      const items = searched.items ?? searched.results ?? [];
      const ids = items.map((item) => item.entry_id ?? item.summary?.entry_id).filter(Boolean);
      if (!ids.includes(activeEntry.entry_id)) {
        throw new MigrationError("REHEARSAL_FAILED", "the current revision was not recallable", { query, results: ids });
      }
      return { detail: { query, results: ids.length, coverage: searched.coverage ?? "full" } };
    });

    await journey("read", () => {
      if (!activeEntry) return { skipped: true, reason: "no_active_entry" };
      // `view` is part of the request, not a default: asking for an entry
      // without saying what to read is an invalid request, and the rehearsal
      // should send the request a real caller sends.
      const read = readService.read({
        principal: reader,
        scope_id,
        items: [{ view: "document", entry_id: activeEntry.entry_id }],
      });
      const item = (read.items ?? [])[0];
      if (!item || item.current_revision_id !== activeEntry.current_revision_id) {
        throw new MigrationError("REHEARSAL_FAILED", "the read did not return the current revision", { entry_id: activeEntry.entry_id });
      }
      return { detail: { entry_id: activeEntry.entry_id, revision_id: item.current_revision_id, blocks: item.document?.blocks?.length ?? null } };
    });

    await journey("source", () => {
      // `source_key` carries U+0000 separators, so it has to be read as bytes;
      // the plain text read returns only the leading "email" and the lookup
      // below would then find no version for a source that exists.
      const source = db.prepare(`SELECT source_version_id, ${SOURCE_KEY_SELECT}, verification FROM knowledge_sources ORDER BY source_version_id LIMIT 1`).get() ?? null;
      if (!source) return { skipped: true, reason: "no_source" };
      const sourceKey = decodeSourceKey(source.source_key);
      const versions = versionsForSource(db, sourceKey);
      if (versions.length === 0) {
        throw new MigrationError("REHEARSAL_FAILED", "a source head resolved to no version", { source_key: sourceKey });
      }
      return { detail: { source_version_id: source.source_version_id, versions: versions.length, state: source.verification } };
    });

    await journey("attachment", () => {
      const attachment = db.prepare("SELECT id, resource_id FROM attachments WHERE resource_id IS NOT NULL ORDER BY id LIMIT 1").get() ?? null;
      if (!attachment) return { skipped: true, reason: "no_attachment" };
      const references = resourceReferences(db, attachment.resource_id);
      const row = db.prepare("SELECT * FROM workspace_resources WHERE resource_id = ?").get(attachment.resource_id);
      const status = resourceStatus({ row, verified: row?.availability !== "unverified", present: row?.storage_class !== "missing" });
      return { detail: { attachment_id: attachment.id, resource_id: attachment.resource_id, references: references.length, availability: status.status } };
    });

    await journey("draft_write", () => {
      const requestId = "req_rehearsal_0001";
      const command = {
        request_id: requestId,
        scope_id,
        action: "create",
        title: "演练写入",
        claim: "演练副本可以接受一次普通知识写入",
        document: {
          schema_version: 1,
          blocks: [{ id: "bk_1", kind: "paragraph", text: "仅在演练副本中存在的段落。", citation_ids: [] }],
        },
        citations: [],
        kind: "rule",
        sensitivity: "normal",
        capture_context: { mode: "explicit_agent" },
      };
      const before = db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions").get().total;
      const first = writeService.execute({ principal: reader, commands: [command] });
      const afterFirst = db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions").get().total;
      const second = writeService.execute({ principal: reader, commands: [command] });
      const afterSecond = db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions").get().total;
      const firstOutcome = first.results?.[0]?.outcome ?? null;
      const secondOutcome = second.results?.[0]?.outcome ?? null;
      if (firstOutcome !== "created" || secondOutcome !== "replayed" || afterFirst !== afterSecond) {
        throw new MigrationError("REHEARSAL_FAILED", "a repeated write was not replayed", {
          first: firstOutcome, second: secondOutcome, before, after_first: afterFirst, after_second: afterSecond,
        });
      }
      return { detail: { first: firstOutcome, second: secondOutcome, revisions_before: before, revisions_after: afterSecond } };
    });

    await journey("context", () => {
      if (!activeEntry) return { skipped: true, reason: "no_active_entry" };
      const link = describeContextLink(db, activeEntry.entry_id);
      const missing = describeContextLink(db, "ke_absent_for_rehearsal");
      if (!link.resolvable || missing.resolvable !== false) {
        throw new MigrationError("REHEARSAL_FAILED", "a context link did not describe its state", { entry_id: activeEntry.entry_id, status: link.status });
      }
      return { detail: { status: link.status, absent_label: missing.status } };
    });

    await journey("daily", () => {
      const decision = authorizeCapture({ principal: reader, mode: "daily", run: {} });
      const denied = (() => {
        try {
          authorizeCapture({ principal: reader, mode: "daily", run: { patrol: true } });
          return false;
        } catch {
          return true;
        }
      })();
      if (decision.allowed !== true || denied !== true) {
        throw new MigrationError("REHEARSAL_FAILED", "the daily capture policy did not hold", { allowed: decision.allowed, denied });
      }
      return { detail: { mode: decision.mode, patrol_refused: denied } };
    });

    await journey("export_preview", async () => {
      if (!activeEntry) return { skipped: true, reason: "no_active_entry" };
      const exported = await exportService.exportRevision({
        entry_id: activeEntry.entry_id,
        revision_id: activeEntry.current_revision_id,
        format: "markdown",
        request_key: `rehearsal:${activeEntry.entry_id}`,
      });
      const result = exported.result ?? exported;
      const bytes = result?.manifest?.inline ?? null;
      if (typeof bytes !== "string" || bytes.length === 0) {
        throw new MigrationError("REHEARSAL_FAILED", "the export preview produced no bytes", { entry_id: activeEntry.entry_id });
      }
      return { detail: { entry_id: activeEntry.entry_id, bytes: bytes.length } };
    });

    const unknownEffects = db.prepare(
      "SELECT operation_id, kind, status, effect_state, attempt FROM workspace_operations WHERE effect_state = 'unknown' OR status = 'needs_action' ORDER BY operation_id",
    ).all();
    journeys.push({
      name: "unfinished_operations",
      status: "ok",
      visible: unknownEffects.map((row) => ({ operation_id: row.operation_id, kind: row.kind, status: row.status, effect_state: row.effect_state, attempt: row.attempt })),
      tables_before: baselineTableCount(db),
      tables_after: baselineTableCount(db),
    });
  } finally {
    db.close();
  }

  const externalWrites = transportCalls.length;
  if (externalWrites > 0) {
    blockers.push({ code: "REHEARSAL_EXTERNAL_WRITE", details: { calls: transportCalls.slice(0, 5) } });
  }
  const failedJourneys = journeys.filter((entry) => entry.status === "failed");
  const skippedJourneys = journeys.filter((entry) => entry.status === "skipped");
  const ok = blockers.length === 0;
  const createdAt = (() => {
    const value = typeof clock === "function" ? clock() : clock;
    return (value instanceof Date ? value : new Date(value)).toISOString();
  })();
  const normalized = {
    staging: `${staging_path}`,
    journeys: journeys.map((entry) => ({ name: entry.name, status: entry.status })),
    external_writes: externalWrites,
    blocking_codes: blockers.map((blocker) => blocker.code).sort(),
  };
  const acceptanceHash = `sha256:${createHash("sha256").update(JSON.stringify(normalized)).digest("hex")}`;
  const report = {
    schema_version: 1,
    report_id: `reh_${acceptanceHash.slice(7, 19)}`,
    created_at: createdAt,
    staging_db: staging_path,
    rehearsal_copy: copyPath,
    scope_id,
    journeys,
    summary: {
      journeys: journeys.length,
      ok: journeys.length - failedJourneys.length - skippedJourneys.length,
      skipped: skippedJourneys.length,
      failed: failedJourneys.length,
      external_writes: externalWrites,
      tables: countTablesFromJourneys(journeys),
    },
    blocking_errors: blockers,
    acceptance: { ok, acceptance_hash: acceptanceHash },
  };
  const reportPath = resolve(rehearsalDir, REHEARSAL_REPORT_FILE);
  const reportHash = atomicWriteJson(reportPath, report);
  return Object.freeze({
    ok,
    report_path: reportPath,
    report_hash: reportHash,
    journeys,
    blocking_errors: blockers,
    external_writes: externalWrites,
    report,
  });
}

function countTablesFromJourneys(journeys) {
  const last = [...journeys].reverse().find((entry) => typeof entry.tables_after === "number");
  return last?.tables_after ?? SCHEMA_V2_TABLE_COUNT;
}
