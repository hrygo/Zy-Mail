/**
 * T28 - deterministic search fixtures and small functional regressions.
 * Capacity, latency and the epoch-1 comparison are in the explicit performance
 * suite; they are not prerequisites of a normal release.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { benchPrincipal } from "../../scripts/knowledge-v2/benchmark.js";
import { buildCorpus, buildQueries, goldenFixture, resolveQuery } from "../../scripts/knowledge-v2/corpus.js";
import { randomBytes } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures/search-golden.json");
const NOW = "2026-10-04T00:00:00.000Z";
const SCOPE = "personal";

describe("T28 the committed fixture is a description, not a recording", () => {
  it("holds the 200 annotated queries and resolves them from the generator", () => {
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
    assert.equal(fixture.schema_version, 1);
    assert.equal(fixture.corpus_entries, 10000);
    assert.equal(fixture.recall_reader_clearance, "normal");
    assert.equal(fixture.queries.length, 200);
    const kinds = {};
    for (const query of fixture.queries) kinds[query.kind] = (kinds[query.kind] ?? 0) + 1;
    assert.deepEqual(kinds, {
      pair: 90,
      email: 25,
      alias: 20,
      duplicate: 20,
      expired: 15,
      history: 15,
      sensitive: 15,
    }, "中文/英文/邮箱/别名/重复/过期/历史/敏感都要有标注查询");
    assert.deepEqual(fixture, goldenFixture({ entries: 10000 }), "the fixture must be reproducible from the seed");
  });

  it("keeps every label resolvable through a corpus selector", () => {
    const corpus = buildCorpus({ entries: 1000 });
    const fixture = buildQueries({ corpus });
    assert.equal(fixture.queries.length, 200);
    for (const query of fixture.queries) {
      const { expect, mustAbsent } = resolveQuery(corpus, query, { principalClearance: "normal" });
      assert.ok(expect.length + mustAbsent.length > 0, `${query.id} has no label`);
      for (const index of [...expect, ...mustAbsent]) {
        assert.ok(Number.isSafeInteger(index) && index >= 0 && index < corpus.items.length, `${query.id} points outside the corpus`);
      }
    }
    // The negatives must exist as live rows, or they would pass by absence.
    for (const query of fixture.queries.filter((row) => row.must_absent_index !== undefined)) {
      const item = corpus.items[query.must_absent_index];
      assert.equal(item.status, "active", `${query.id}: a negative must be an active row`);
      if (query.kind !== "sensitive") assert.equal(item.expired, query.kind === "expired", `${query.id}: expiry is the only reason it may be absent`);
    }
  });
});

/**
 * A draft is a decision not to publish yet, so it must not be searchable --
 * and writing one must not fail. The DDL admits terms only for active entries;
 * the write path used to call the indexer anyway, and every draft create was a
 * hard failure the benchmark corpus hit on its 67th entry.
 */
describe("T28 a draft is written, not indexed", () => {
  it("creates a draft, keeps its terms empty and still finds it by browse", () => {
    const db = createDatabase(":memory:");
    createSchemaV2(db, { appVersion: "test" });
    const writes = createWriteService({ db, randomBytes, clock: () => new Date(NOW) });
    const principal = createPrincipal({
      principal_id: "t28-writer",
      kind: "agent",
      scopes: [SCOPE],
      capabilities: ["knowledge_read", "knowledge_write"],
      clearance: "restricted",
    });
    const receipt = writes.execute({
      principal,
      commands: [{
        request_id: "req_t28_draft_000001",
        scope_id: SCOPE,
        action: "create",
        title: "尚未发布的结论",
        claim: "这条说法还没有定稿",
        document: {
          schema_version: 1,
          blocks: [{ id: "bk_1", kind: "paragraph", text: "草稿正文", citation_ids: [] }],
        },
        citations: [],
        kind: "analysis",
        sensitivity: "normal",
        initial_status: "draft",
        capture_context: { mode: "explicit_agent" },
      }],
    }).results[0];
    assert.equal(receipt.outcome, "created", JSON.stringify(receipt.error ?? {}));
    assert.equal(receipt.index_state, "not_applicable");
    assert.ok(receipt.warnings.some((warning) => /draft/i.test(warning)));

    const index = createTermService({ db });
    assert.deepEqual(index.tokensFor(receipt.entry_id), [], "a draft keeps no searchable wording");
    assert.equal(
      db.prepare("SELECT index_version FROM knowledge_entries WHERE entry_id = ?").get(receipt.entry_id).index_version,
      index.stats().tokenizer_version,
      "the draft must read as deliberately unindexed, not as an entry somebody forgot",
    );

    const search = createSearchService({ db, index, clock: () => new Date(NOW) });
    const reader = benchPrincipal({ write: false, clearance: "normal" });
    const recall = search.search({ principal: reader, scope_id: SCOPE, query: "尚未发布的结论", purpose: "recall", limit: 10 });
    assert.deepEqual(recall.items.map((item) => item.entry_id), []);
    const browse = search.search({ principal: reader, scope_id: SCOPE, query: "", purpose: "browse", limit: 10 });
    assert.deepEqual(browse.items.map((item) => item.entry_id), [receipt.entry_id], "browse is how a draft is found before publishing");
    db.close();
  });

});
