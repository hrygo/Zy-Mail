#!/usr/bin/env node
/**
 * T28 - the store has to be measured, not asserted.
 *
 * S77 and S78 are budgets, and a budget that is only claimed is not a budget.
 * So this script builds a corpus of 4 KiB entries from a fixed seed, writes it
 * through the real write service, queries it through the real search service
 * with the committed 200-query fixture, and reports what actually happened:
 * p50/p95 per operation, the SQL statements each call issued, the bytes each
 * call materialised into JavaScript, the lock each transaction held, the index
 * rows, and the database on disk.
 *
 * Two measurements matter beyond latency. `bytes_returned` counts the rows a
 * statement handed back to JavaScript, JSON-encoded -- the honest instrumented
 * reading of "the process read this much", and the number that catches a list
 * pulling whole documents. `document_json` counts statements that named the
 * document column, which for a list or a search must be zero.
 *
 * The baseline leg is a different kind of measurement: the same corpus is fed
 * to the epoch-1 search service in a detached worktree of `b116663`, and the
 * two recall numbers are compared. Recall@10 is capped at ten per query, so a
 * query whose label set is larger than the page is not scored against a
 * denominator the page size makes unreachable.
 */
import { execFileSync } from "node:child_process";
import { randomBytes as cryptoRandomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createReadService } from "../../src/knowledge/read.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { COMMON_TERM, buildCorpus, buildQueries, resolveQuery } from "./corpus.js";

export const GATE_SIZE = 10000;
export const RECALL_GATE = 0.95;
export const SPEED_GATES = Object.freeze({ list: 100, search: 200, write: 200, lock: 100 });
export const SAMPLE_COUNTS = Object.freeze({ reads: 500, writes: 100 });
export const BASELINE_REF = "b116663";

const SCOPE = "personal";
const NOW = "2026-10-04T00:00:00.000Z";
const PAST = "2026-01-01T00:00:00.000Z";
const HERE = dirname(fileURLToPath(import.meta.url));
// The baseline harness runs inside a checkout of the baseline commit, where
// `./src` is the epoch-1 tree. It lives with the fixtures for that reason: its
// imports are deliberately not resolvable from this tree, and a file under
// `scripts/` must not carry imports this tree cannot resolve.
const BASELINE_HARNESS = resolve(HERE, "../../test/knowledge-v2/fixtures/baseline-harness.mjs");

/** Nearest-rank percentile, so p95 is an observation and never an interpolation. */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

function summarise(values) {
  return {
    samples: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: values.length === 0 ? null : Math.max(...values),
    cold: values.length === 0 ? null : values[0],
  };
}

/**
 * Count what each statement handed back, and how long each outermost
 * transaction was live.
 *
 * The row bytes are the JSON encoding of what the statement returned to
 * JavaScript. That is deliberately not a claim about disk pages: it is the
 * number that shows a summary list reading a document it does not display.
 */
export function instrument(db) {
  const stats = { statements: [], lock_ms: [], row_bytes: 0 };
  const reset = () => {
    stats.statements.length = 0;
    stats.lock_ms.length = 0;
    stats.row_bytes = 0;
  };
  let depth = 0;
  const proxied = new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (sql) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(stmt, method) {
              if (method === "get" || method === "all" || method === "run") {
                return (...args) => {
                  stats.statements.push(sql);
                  const result = stmt[method](...args);
                  if (result !== undefined && result !== null) {
                    stats.row_bytes += Buffer.byteLength(JSON.stringify(result), "utf8");
                  }
                  return result;
                };
              }
              const value = stmt[method];
              return typeof value === "function" ? value.bind(stmt) : value;
            },
          });
        };
      }
      if (property === "transaction") {
        return (fn) => {
          const wrapped = target.transaction(fn);
          return (...args) => {
            depth += 1;
            const start = process.hrtime.bigint();
            try {
              return wrapped(...args);
            } finally {
              depth -= 1;
              if (depth === 0) {
                stats.lock_ms.push(Number(process.hrtime.bigint() - start) / 1e6);
              }
            }
          };
        };
      }
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxied, stats, reset };
}

export function benchPrincipal({ write = true, clearance = "restricted" } = {}) {
  return createPrincipal({
    principal_id: write ? "bench_writer" : "bench_reader",
    kind: "agent",
    scopes: [SCOPE],
    capabilities: write ? ["knowledge_read", "knowledge_write"] : ["knowledge_read"],
    clearance,
  });
}

function blockOf(text) {
  return {
    schema_version: 1,
    blocks: [{ id: "bk_1", kind: "paragraph", text, citation_ids: [] }],
  };
}

export function openBenchDatabase(file) {
  const db = createDatabase(file);
  // The application opens its database in WAL (src/db/index.js), so the
  // measurement uses the same journal mode. Without it every one of the
  // corpus writes pays a full fsync that production does not pay, and the
  // ingest number stops being about the index.
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  createSchemaV2(db, { appVersion: "knowledge-v2-benchmark" });
  return db;
}

/**
 * Write the corpus through the real services.
 *
 * Three shapes of entry need more than one command, and each is what the
 * corpus labels require: an archived entry is created and then archived (so
 * its terms are cleared by the real lifecycle); an expired entry is written
 * with a validity window that has already passed; and a history entry -- the
 * ones the fixture asks for by their obsolete token -- is written with that
 * token in a first revision and then revised to the current wording, which is
 * the only way "an old revision's words must not answer" is a real test.
 */
export function ingestCorpus(db, corpus, {
  clock = () => new Date(NOW),
  randomBytes = cryptoRandomBytes,
  twoRevisionIndices = new Set(),
  onProgress = null,
} = {}) {
  const writes = createWriteService({ db, randomBytes, clock });
  const principal = benchPrincipal();
  const entryByIndex = new Map();
  const revisionByIndex = new Map();
  const started = Date.now();
  let created = 0;
  let archived = 0;
  let revised = 0;

  for (const item of corpus.items) {
    const requestId = `req_benchmark_create_${String(item.index).padStart(7, "0")}`;
    const isDraft = item.status === "draft";
    const needsHistory = twoRevisionIndices.has(item.index);
    const command = {
      request_id: requestId,
      scope_id: SCOPE,
      action: "create",
      title: needsHistory ? `旧版 ${item.title}` : item.title,
      claim: needsHistory ? `旧版结论：${item.obsolete_token}` : item.claim,
      document: blockOf(needsHistory ? item.obsolete_text : item.body),
      citations: [],
      kind: item.kind,
      sensitivity: item.sensitivity,
      initial_status: isDraft ? "draft" : "active",
      valid_until: item.expired ? PAST : null,
      tags: item.tags,
      capture_context: { mode: "explicit_agent" },
    };
    const receipt = writes.execute({ principal, commands: [command] }).results[0];
    if (receipt.outcome !== "created") {
      throw new Error(`corpus entry ${item.index} did not write: ${receipt.outcome} ${receipt.error?.code ?? ""}`);
    }
    created += 1;
    entryByIndex.set(item.index, receipt.entry_id);
    revisionByIndex.set(item.index, receipt.revision_id);

    if (needsHistory) {
      const revision = writes.execute({
        principal,
        commands: [{
          request_id: `req_benchmark_revise_${String(item.index).padStart(7, "0")}`,
          scope_id: SCOPE,
          action: "revise",
          entry_id: receipt.entry_id,
          expected_revision_id: receipt.revision_id,
          patch: {
            title: item.title,
            claim: item.claim,
            document: blockOf(item.body),
          },
          capture_context: { mode: "explicit_agent" },
        }],
      }).results[0];
      if (revision.outcome !== "revised") {
        throw new Error(`history entry ${item.index} did not revise: ${revision.outcome} ${revision.error?.code ?? ""}`);
      }
      revised += 1;
      revisionByIndex.set(item.index, revision.revision_id);
    }

    if (item.status === "archived") {
      const archivedResult = writes.execute({
        principal,
        commands: [{
          request_id: `req_benchmark_archive_${String(item.index).padStart(7, "0")}`,
          scope_id: SCOPE,
          action: "archive",
          entry_id: receipt.entry_id,
          expected_revision_id: revisionByIndex.get(item.index),
          reason: "benchmark corpus",
          capture_context: { mode: "explicit_agent" },
        }],
      }).results[0];
      if (archivedResult.outcome !== "archived") {
        throw new Error(`corpus entry ${item.index} did not archive: ${archivedResult.outcome} ${archivedResult.error?.code ?? ""}`);
      }
      archived += 1;
      revisionByIndex.set(item.index, archivedResult.revision_id);
    }

    if (item.index % 1000 === 0 && onProgress) onProgress(item.index, corpus.entries);
  }

  return {
    ingest_ms: Date.now() - started,
    created,
    archived,
    revised,
    index: createTermService({ db }).stats(),
    entryByIndex,
    revisionByIndex,
  };
}

/**
 * Recall@10 with the denominator capped by the page.
 *
 * A query whose label set holds thirty rows cannot score above 10/30 against a
 * ten-row page, and reporting that as a recall failure would say more about
 * the fixture than about the search. The cap is `min(|expect|, 10)`, and
 * `must_absent` is counted separately because a leak is a failure, never a
 * rounding error in a percentage.
 */
export function recallAt10({ corpus, queries, results, entryByIndex, clearance = "normal" }) {
  const indexOfEntry = new Map([...entryByIndex].map(([index, entryId]) => [entryId, index]));
  const byKind = {};
  let found = 0;
  let possible = 0;
  let leaks = 0;
  let negativeQueries = 0;
  let positiveQueries = 0;
  const misses = [];

  for (const query of queries) {
    const page = results.get(query.id) ?? [];
    const got = new Set(page.map((entryId) => indexOfEntry.get(entryId)).filter((value) => value !== undefined));
    const { expect, mustAbsent } = resolveQuery(corpus, query, { principalClearance: clearance });
    const kind = byKind[query.kind] ?? (byKind[query.kind] = {
      queries: 0, expect: 0, found: 0, possible: 0, leaked: 0,
    });
    const capped = Math.min(expect.length, 10);
    const hits = Math.min(expect.filter((index) => got.has(index)).length, capped);
    kind.queries += 1;
    kind.expect += expect.length;
    kind.possible += capped;
    kind.found += hits;
    found += hits;
    possible += capped;
    if (expect.length > 0) positiveQueries += 1;
    if (mustAbsent.length > 0) negativeQueries += 1;
    const leaked = mustAbsent.filter((index) => got.has(index));
    kind.leaked += leaked.length;
    leaks += leaked.length;
    if (expect.length > 0 && hits < capped) {
      misses.push({ id: query.id, kind: query.kind, expect: expect.length, found: hits });
    }
  }
  return {
    recall_at_10: possible === 0 ? null : Number((found / possible).toFixed(4)),
    positive_queries: positiveQueries,
    negative_queries: negativeQueries,
    labels_expected: possible,
    labels_found: found,
    leaks,
    by_kind: byKind,
    misses: misses.slice(0, 12),
  };
}

/** Run the fixture queries and return query id -> page of entry ids. */
export function runRecallQueries({ search, principal, queries }) {
  const results = new Map();
  for (const query of queries) {
    const page = search.search({
      principal,
      scope_id: SCOPE,
      query: query.query,
      purpose: "recall",
      limit: 10,
    });
    results.set(query.id, page.items.map((item) => item.entry_id));
  }
  return results;
}

function pickActive(corpus, count, start = 0) {
  const picked = [];
  for (let index = start; index < corpus.items.length && picked.length < count; index += 1) {
    const item = corpus.items[index];
    if (item.status !== "active") continue;
    picked.push(item.index);
  }
  return picked;
}

/**
 * S77: at least 500 hot reads and 100 writes against the standard set.
 *
 * "list" is ten summaries in one read -- the R06 path. "search" is a recall
 * query cycled over the fixture's positive queries. "write" is a revise of an
 * existing entry, so the number includes the revision, the head move, the
 * terms and the receipt. The lock figure is the outermost transaction
 * wrapper's lifetime, which is the window in which the write transaction is
 * live.
 */
export function measureLatency({ db, corpus, queries, entryByIndex, revisionByIndex, samples = SAMPLE_COUNTS }) {
  const spy = instrument(db);
  const reads = createReadService({ db: spy.db, clock: () => new Date(NOW) });
  const index = createTermService({ db: spy.db });
  const search = createSearchService({ db: spy.db, index, clock: () => new Date(NOW) });
  const writes = createWriteService({ db: spy.db, randomBytes: cryptoRandomBytes, clock: () => new Date(NOW) });
  const reader = benchPrincipal({ write: false, clearance: "normal" });
  const writer = benchPrincipal();

  const summaryItems = pickActive(corpus, 10)
    .map((index) => ({ entry_id: entryByIndex.get(index), view: "summary" }));
  const positive = queries.filter((query) => !["expired", "history", "sensitive"].includes(query.kind));

  const phases = {};
  const record = (name, run, { iterations, lock = false }) => {
    const durations = [];
    const statements = [];
    const bytes = [];
    const documentReads = [];
    spy.reset();
    for (let i = 0; i < iterations; i += 1) {
      spy.reset();
      const started = process.hrtime.bigint();
      run(i);
      durations.push(Number(process.hrtime.bigint() - started) / 1e6);
      statements.push(spy.stats.statements.length);
      bytes.push(spy.stats.row_bytes);
      documentReads.push(spy.stats.statements.filter((sql) => /document_json/.test(sql)).length);
    }
    phases[name] = {
      ...summarise(durations),
      statements: summarise(statements),
      bytes_returned: summarise(bytes),
      document_json_reads: documentReads.reduce((total, value) => total + value, 0),
      lock: lock ? summarise(spy.stats.lock_ms) : null,
    };
  };

  record("list", () => reads.read({ principal: reader, scope_id: SCOPE, items: summaryItems }), {
    iterations: samples.reads,
  });
  record("search", (i) => {
    const query = positive[i % positive.length];
    return search.search({ principal: reader, scope_id: SCOPE, query: query.query, purpose: "recall", limit: 10 });
  }, { iterations: samples.reads });
  record("browse", () => search.search({ principal: reader, scope_id: SCOPE, query: "", purpose: "browse", limit: 20 }), {
    iterations: Math.min(samples.reads, 100),
  });

  const writeIds = pickActive(corpus, samples.writes, 11);
  const writeDurations = [];
  const writeStatements = [];
  const writeBytes = [];
  const writeDocumentReads = [];
  const writeLocks = [];
  spy.reset();
  for (let i = 0; i < writeIds.length; i += 1) {
    const index = writeIds[i];
    spy.reset();
    const started = process.hrtime.bigint();
    const receipt = writes.execute({
      principal: writer,
      commands: [{
        request_id: `req_benchmark_write_${String(i).padStart(7, "0")}`,
        scope_id: SCOPE,
        action: "revise",
        entry_id: entryByIndex.get(index),
        expected_revision_id: revisionByIndex.get(index),
        patch: { claim: `基准修订 ${i}` },
        capture_context: { mode: "explicit_agent" },
      }],
    }).results[0];
    writeDurations.push(Number(process.hrtime.bigint() - started) / 1e6);
    writeStatements.push(spy.stats.statements.length);
    writeBytes.push(spy.stats.row_bytes);
    writeDocumentReads.push(spy.stats.statements.filter((sql) => /document_json/.test(sql)).length);
    writeLocks.push(...spy.stats.lock_ms);
    if (receipt.outcome !== "revised") {
      throw new Error(`benchmark write ${i} failed: ${receipt.outcome} ${receipt.error?.code ?? ""}`);
    }
    revisionByIndex.set(index, receipt.revision_id);
  }
  phases.write = {
    ...summarise(writeDurations),
    statements: summarise(writeStatements),
    bytes_returned: summarise(writeBytes),
    document_json_reads: writeDocumentReads.reduce((total, value) => total + value, 0),
    lock: summarise(writeLocks),
  };

  return phases;
}

/** The common-term query, whose candidate set must exceed the budget. */
export function budgetLimitedQuery({ search, principal }) {
  const page = search.search({ principal, scope_id: SCOPE, query: COMMON_TERM, purpose: "recall", limit: 10 });
  return {
    query: COMMON_TERM,
    coverage: page.coverage,
    search_complete: page.search_complete,
    warnings: page.warnings,
    items: page.items.length,
  };
}

function databaseSize(file) {
  const bytes = (candidate) => (existsSync(candidate) ? statSync(candidate).size : 0);
  return {
    path: file,
    db_bytes: bytes(file),
    wal_bytes: bytes(`${file}-wal`),
    shm_bytes: bytes(`${file}-shm`),
  };
}

function environment() {
  return {
    measured_at: new Date().toISOString(),
    node: process.version,
    platform: platform(),
    release: release(),
    cpu: cpus()[0]?.model ?? "unknown",
    cpus: cpus().length,
    total_memory_bytes: totalmem(),
    os: `${platform()} ${release()}`,
  };
}

/**
 * The full S77/S78 measurement for one corpus size.
 *
 * The database is a real file, because a size claim about `:memory:` is not a
 * claim about anything on disk. `cold` is the first call of each phase, before
 * the hot loop.
 */
export function runSize({
  entries,
  directory,
  samples = SAMPLE_COUNTS,
  seed,
  bodyBytes,
  gate = true,
  keepDatabase = false,
  onProgress = null,
}) {
  const file = join(directory, `knowledge-bench-${entries}.db`);
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(file + suffix)) rmSync(file + suffix, { force: true });
  }
  const db = openBenchDatabase(file);
  const corpus = buildCorpus({ entries, ...(seed ? { seed } : {}), ...(bodyBytes ? { bodyBytes } : {}) });
  const fixture = buildQueries({ corpus });
  const historyIndices = new Set(
    fixture.queries.filter((query) => query.kind === "history").map((query) => query.must_absent_index),
  );
  const ingested = ingestCorpus(db, corpus, { twoRevisionIndices: historyIndices, onProgress });
  const index = createTermService({ db });
  const search = createSearchService({ db, index, clock: () => new Date(NOW) });
  const reader = benchPrincipal({ write: false, clearance: "normal" });
  const results = runRecallQueries({ search, principal: reader, queries: fixture.queries });
  const recall = recallAt10({
    corpus,
    queries: fixture.queries,
    results,
    entryByIndex: ingested.entryByIndex,
  });
  const latency = measureLatency({
    db,
    corpus,
    queries: fixture.queries,
    entryByIndex: ingested.entryByIndex,
    revisionByIndex: ingested.revisionByIndex,
    samples,
  });
  const budget = budgetLimitedQuery({ search, principal: reader });
  const terms = createTermService({ db }).stats();
  const sqliteVersion = db.prepare("SELECT sqlite_version() AS version").get().version;
  const pageStats = db.prepare("SELECT page_count, page_size FROM pragma_page_count(), pragma_page_size()").get();
  // Fold the WAL back into the database file before measuring, so the size
  // reported is the store rather than the recent write buffer.
  db.pragma("wal_checkpoint(TRUNCATE)");
  const size = databaseSize(file);
  if (!keepDatabase) db.close();
  const gates = {
    list_p95_ms: { value: latency.list.p95, limit: SPEED_GATES.list, pass: latency.list.p95 <= SPEED_GATES.list },
    search_p95_ms: { value: latency.search.p95, limit: SPEED_GATES.search, pass: latency.search.p95 <= SPEED_GATES.search },
    browse_p95_ms: { value: latency.browse.p95, limit: SPEED_GATES.search, pass: latency.browse.p95 <= SPEED_GATES.search },
    write_p95_ms: { value: latency.write.p95, limit: SPEED_GATES.write, pass: latency.write.p95 <= SPEED_GATES.write },
    lock_p95_ms: { value: latency.write.lock.p95, limit: SPEED_GATES.lock, pass: latency.write.lock.p95 <= SPEED_GATES.lock },
    recall_at_10: { value: recall.recall_at_10, limit: RECALL_GATE, pass: recall.recall_at_10 >= RECALL_GATE },
    negative_leaks: { value: recall.leaks, limit: 0, pass: recall.leaks === 0 },
    budget_limited: {
      value: budget.coverage,
      limit: "budget_limited",
      pass: budget.coverage === "budget_limited" && budget.search_complete === false,
    },
    list_reads_no_document: {
      value: latency.list.document_json_reads,
      limit: 0,
      pass: latency.list.document_json_reads === 0 && latency.list.statements.max <= 2,
    },
  };
  return {
    entries,
    gate,
    body_bytes: corpus.target_body_bytes,
    ingest_ms: ingested.ingest_ms,
    created: ingested.created,
    archived: ingested.archived,
    revised: ingested.revised,
    sqlite_version: sqliteVersion,
    db_size: { ...size, pages: pageStats.page_count, page_size: pageStats.page_size },
    index: terms,
    recall,
    budget_limited: budget,
    latency,
    gates,
    pass: Object.values(gates).every((row) => row.pass),
  };
}

/* ---------------------------------------------------------------- baseline */

const BASELINE_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** A deterministic epoch-1 public id: prefix + 26 base32 characters. */
export function baselineId(prefix, index) {
  let value = index + 1;
  let encoded = "";
  while (value > 0) {
    encoded = BASELINE_ALPHABET[value % 32] + encoded;
    value = Math.floor(value / 32);
  }
  return `${prefix}_${encoded.padStart(26, "a")}`;
}

/**
 * Feed the same corpus to the epoch-1 search service.
 *
 * The old service has no notion of a revision history through this API, so the
 * history queries -- which exist to prove that a rewritten entry stops
 * answering to its deleted wording -- are excluded here. Every other query,
 * positive and negative, sees the same rows with the same text.
 */
export function baselineInput({ corpus, queries }) {
  const items = corpus.items
    .filter((item) => item.status === "active")
    .map((item) => ({
      index: item.index,
      entry_id: baselineId("kn", item.index),
      revision_id: baselineId("kr", item.index),
      title: item.title,
      claim: item.claim,
      context: item.subtopic,
      body: item.body,
      status: item.status,
      sensitivity: item.sensitivity,
      valid_until: item.expired ? PAST : null,
    }));
  return {
    items,
    queries: queries.filter((query) => query.kind !== "history").map((query) => ({ id: query.id, query: query.query })),
  };
}

export function runBaseline({ corpus, queries, directory, ref = BASELINE_REF, keepWorktree = false }) {
  const repo = resolve(HERE, "../..");
  const worktree = join(directory, `baseline-${ref}`);
  if (!existsSync(join(worktree, "src", "workspace", "search.js"))) {
    execFileSync("git", ["worktree", "add", "--detach", "--force", worktree, ref], { cwd: repo, stdio: "pipe" });
  }
  if (!existsSync(join(worktree, "node_modules"))) {
    try {
      symlinkSync(join(repo, "node_modules"), join(worktree, "node_modules"), "dir");
    } catch {
      // The baseline harness imports only node: builtins and its own sources.
    }
  }
  cpSync(BASELINE_HARNESS, join(worktree, ".knowledge-baseline-harness.mjs"), { force: true });
  const input = baselineInput({ corpus, queries });
  const inputPath = join(directory, `baseline-input-${corpus.entries}.json`);
  const outputPath = join(directory, `baseline-output-${corpus.entries}.json`);
  writeFileSync(inputPath, `${JSON.stringify(input)}\n`);
  execFileSync(process.execPath, [join(worktree, ".knowledge-baseline-harness.mjs"), inputPath, outputPath], {
    cwd: worktree,
    stdio: "pipe",
  });
  const output = JSON.parse(readFileSync(outputPath, "utf8"));
  if (!keepWorktree) {
    execFileSync("git", ["worktree", "remove", "--force", worktree], { cwd: repo, stdio: "pipe" });
  }
  const entryByIndex = new Map(input.items.map((item) => [item.index, item.entry_id]));
  const results = new Map(output.results.map((row) => [row.id, row.entry_ids]));
  const compared = queries.filter((query) => query.kind !== "history");
  return {
    ref,
    indexed: output.indexed,
    requested: output.requested,
    index_ms: output.index_ms,
    query_ms: output.query_ms,
    recall: recallAt10({ corpus, queries: compared, results, entryByIndex }),
  };
}

/**
 * S78 asks two things of the same rows: clear the floor, and not fall below
 * the epoch-1 search. Both legs are recalled the same way, so the comparison
 * is built in one place and the benchmark and the acceptance test cannot drift
 * apart on which numbers are being compared.
 */
export function compareToBaseline({ newRecallAt10, baselineRecallAt10 }) {
  return {
    new_recall_at_10: newRecallAt10,
    old_recall_at_10: baselineRecallAt10,
    not_lower_than_old: newRecallAt10 >= baselineRecallAt10,
    pass: newRecallAt10 >= RECALL_GATE && newRecallAt10 >= baselineRecallAt10,
  };
}

/* -------------------------------------------------------------------- run */

export function runBenchmark({
  sizes = [1000, GATE_SIZE],
  gateSize = GATE_SIZE,
  samples = SAMPLE_COUNTS,
  seed,
  bodyBytes,
  baseline = true,
  baselineSize = null,
  directory = null,
  onProgress = null,
} = {}) {
  const workspace = directory ?? join(process.cwd(), ".knowledge-benchmark");
  mkdirSync(workspace, { recursive: true });
  const report = {
    schema_version: 1,
    environment: environment(),
    gates: SPEED_GATES,
    recall_gate: RECALL_GATE,
    sample_counts: samples,
    gate_size: gateSize,
    sizes: [],
    baseline: null,
  };
  for (const entries of sizes) {
    onProgress?.(`measuring ${entries} entries`);
    report.sizes.push(runSize({
      entries,
      directory: workspace,
      samples,
      seed,
      bodyBytes,
      gate: entries === gateSize,
      onProgress: (done, total) => onProgress?.(`  wrote ${done}/${total}`),
    }));
  }
  const gate = report.sizes.find((row) => row.entries === gateSize);
  if (baseline) {
    const size = baselineSize ?? gateSize;
    onProgress?.(`baseline ${BASELINE_REF} over ${size} entries`);
    const corpus = buildCorpus({ entries: size, ...(seed ? { seed } : {}), ...(bodyBytes ? { bodyBytes } : {}) });
    const fixture = buildQueries({ corpus });
    report.baseline = { entries: size, ...runBaseline({ corpus, queries: fixture.queries, directory: workspace }) };
    const compared = report.sizes.find((row) => row.entries === size);
    if (compared) {
      report.baseline.comparison = compareToBaseline({
        newRecallAt10: compared.recall.recall_at_10,
        baselineRecallAt10: report.baseline.recall.recall_at_10,
      });
    }
  }
  // Only the gate size carries the release budgets; a larger diagnostic run
  // reports its numbers without failing the gate that was never written for it.
  report.pass = (gate ? gate.pass : report.sizes.every((size) => size.pass))
    && (report.baseline?.comparison?.pass ?? true);
  return report;
}

function main() {
  const args = process.argv.slice(2);
  const flag = (name, fallback = null) => {
    const at = args.indexOf(`--${name}`);
    return at >= 0 ? args[at + 1] : fallback;
  };
  const has = (name) => args.includes(`--${name}`);
  const sizes = String(flag("sizes", `${1000},${GATE_SIZE}`))
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isSafeInteger(value) && value > 0);
  const out = flag("out");
  const directory = flag("dir") ?? join(process.cwd(), ".knowledge-benchmark");
  const report = runBenchmark({
    sizes,
    gateSize: Number(flag("gate", GATE_SIZE)),
    bodyBytes: flag("body-bytes") ? Number(flag("body-bytes")) : undefined,
    samples: {
      reads: Number(flag("reads", SAMPLE_COUNTS.reads)),
      writes: Number(flag("writes", SAMPLE_COUNTS.writes)),
    },
    baseline: !has("no-baseline"),
    baselineSize: flag("baseline-size") ? Number(flag("baseline-size")) : null,
    directory,
    onProgress: (message) => process.stderr.write(`${message}\n`),
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), text);
    process.stderr.write(`wrote ${resolve(out)}\n`);
  } else {
    process.stdout.write(text);
  }
  process.exitCode = report.pass ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
