#!/usr/bin/env node
/**
 * T28 baseline: run the epoch-1 search over the same corpus.
 *
 * S78 asks whether the new recall is at least as good as the old one over one
 * dataset, so the dataset has to be fed to the old code, not re-derived from
 * what the new code returned. That is all this file does, and it is why it
 * lives with the fixtures instead of under `scripts/`: the file is copied into
 * a checkout of the baseline commit, where `./src` is the old `./src`, so its
 * imports resolve there and deliberately not here.
 *
 * Input, produced by `benchmark.js`:
 *   { items: [{ index, entry_id, revision_id, title, claim, context, body,
 *               status, sensitivity, valid_until }],
 *     queries: [{ id, query }] }
 * Output: { results: [{ id, entry_ids }], indexed, index_ms, query_ms }
 *
 * `entry_id`/`revision_id` are real epoch-1 public ids because the old service
 * validates them; `index` is how the caller maps a hit back to the corpus row.
 */
import { readFileSync, writeFileSync } from "node:fs";

import { createDatabase } from "./src/db/driver.js";
import { initSchema } from "./src/db/index.js";
import { createWorkspaceSearchService } from "./src/workspace/search.js";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  console.error("usage: baseline-harness.mjs <input.json> <output.json>");
  process.exit(2);
}
const input = JSON.parse(readFileSync(inputPath, "utf8"));

const db = createDatabase(":memory:");
initSchema(db);
const search = createWorkspaceSearchService({ db });

const indexStarted = Date.now();
let indexed = 0;
for (const item of input.items) {
  const result = search.indexKnowledge({
    entry_id: item.entry_id,
    revision_id: item.revision_id,
    title: item.title,
    claim: item.claim,
    context: item.context ?? "",
    body: item.body ?? "",
    status: item.status,
    sensitivity: item.sensitivity,
    valid_until: item.valid_until ?? null,
    evidence_count: 0,
    entities: [],
    dates: [],
  });
  if (result && result.degraded !== true) indexed += 1;
}
const indexMs = Date.now() - indexStarted;

const queryStarted = Date.now();
const results = [];
for (const query of input.queries) {
  const page = search.search({
    query: query.query,
    query_class: "user_search",
    page_size: 10,
    filters: { status: "active" },
  });
  results.push({ id: query.id, entry_ids: page.data.map((item) => item.entry_id) });
}
const queryMs = Date.now() - queryStarted;

writeFileSync(outputPath, `${JSON.stringify({
  schema_version: 1,
  indexed,
  requested: input.items.length,
  index_ms: indexMs,
  query_ms: queryMs,
  degraded: false,
  results,
}, null, 2)}\n`);
console.log(`baseline indexed ${indexed}/${input.items.length} documents in ${indexMs}ms, ${results.length} queries in ${queryMs}ms`);
