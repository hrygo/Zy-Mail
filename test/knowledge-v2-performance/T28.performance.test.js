/**
 * Explicit 10k S77/S78 performance revalidation. The normal release suite
 * reuses accepted performance evidence; this file runs only with --performance.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  GATE_SIZE, RECALL_GATE, SAMPLE_COUNTS, SPEED_GATES,
  compareToBaseline, runBaseline, runSize,
} from "../../scripts/knowledge-v2/benchmark.js";
import { buildCorpus, buildQueries } from "../../scripts/knowledge-v2/corpus.js";

const GATE_ENTRIES = Number(process.env.KNOWLEDGE_V2_BENCH_ENTRIES ?? GATE_SIZE);

describe("T28 S77/S78 at the standard set", () => {
  const directory = mkdtempSync(join(tmpdir(), "kz-t28-"));
  const state = { size: null, corpus: null, queries: null, baseline: null };

  before(() => {
    state.size = runSize({
      entries: GATE_ENTRIES,
      directory,
      samples: SAMPLE_COUNTS,
    });
    state.corpus = buildCorpus({ entries: GATE_ENTRIES });
    state.queries = buildQueries({ corpus: state.corpus }).queries;
    state.baseline = runBaseline({ corpus: state.corpus, queries: state.queries, directory });
  });

  after(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("keeps every S77 p95 inside its budget at the standard set", () => {
    const size = state.size;
    assert.equal(size.entries, GATE_ENTRIES);
    assert.equal(size.created, GATE_ENTRIES, "every corpus entry must be written");
    assert.ok(size.archived > 0, "the corpus contains archived entries");
    assert.ok(size.revised > 0, "the corpus contains rewritten entries");
    assert.ok(size.latency.list.samples >= SAMPLE_COUNTS.reads, "at least 500 hot list reads");
    assert.ok(size.latency.search.samples >= SAMPLE_COUNTS.reads, "at least 500 hot searches");
    assert.ok(size.latency.write.samples >= SAMPLE_COUNTS.writes, "at least 100 ordinary writes");
    assert.ok(size.latency.list.p95 <= SPEED_GATES.list, `list p95 ${size.latency.list.p95} over ${SPEED_GATES.list}ms`);
    assert.ok(size.latency.search.p95 <= SPEED_GATES.search, `search p95 ${size.latency.search.p95} over ${SPEED_GATES.search}ms`);
    assert.ok(size.latency.write.p95 <= SPEED_GATES.write, `write p95 ${size.latency.write.p95} over ${SPEED_GATES.write}ms`);
    assert.ok(size.latency.write.lock.p95 <= SPEED_GATES.lock, `lock p95 ${size.latency.write.lock.p95} over ${SPEED_GATES.lock}ms`);
    assert.ok(size.latency.write.lock.samples >= SAMPLE_COUNTS.writes, "every write must report the lock it held");
  });

  it("reads ten summaries in one statement and never pulls a document", () => {
    const list = state.size.latency.list;
    assert.equal(list.statements.max, 1, `a summary list took ${list.statements.max} statements`);
    assert.equal(list.document_json_reads, 0, "a summary must not select the document column");
    assert.ok(list.p95 <= SPEED_GATES.list);
  });

  it("S78: Recall@10 clears the floor with no label leaking out", () => {
    const recall = state.size.recall;
    assert.ok(recall.recall_at_10 >= RECALL_GATE, `recall ${recall.recall_at_10} below ${RECALL_GATE}`);
    assert.equal(recall.leaks, 0, `${recall.leaks} expired, stale or restricted labels were returned`);
    assert.equal(state.size.gates.negative_leaks.pass, true);
    for (const kind of ["pair", "email", "alias", "duplicate"]) {
      assert.equal(recall.by_kind[kind].leaked, 0, `${kind} returned a label it must not`);
    }
  });

  it("S78: is not worse than the epoch-1 search over the same rows", () => {
    const comparison = compareToBaseline({
      newRecallAt10: state.size.recall.recall_at_10,
      baselineRecallAt10: state.baseline.recall.recall_at_10,
    });
    assert.equal(comparison.pass, true, JSON.stringify(comparison));
    assert.ok(comparison.new_recall_at_10 >= comparison.old_recall_at_10,
      `new ${comparison.new_recall_at_10} < old ${comparison.old_recall_at_10}`);
    assert.equal(state.baseline.indexed, state.baseline.requested, "the baseline indexed the whole dataset");
  });

  it("says the common-term answer is not complete", () => {
    assert.equal(state.size.budget_limited.coverage, "budget_limited");
    assert.equal(state.size.budget_limited.search_complete, false);
    assert.ok(state.size.budget_limited.warnings.some((warning) => /candidates/i.test(warning)));
  });
});
