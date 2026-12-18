import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const scripts = [
  "scripts/pipeline/fetch-sent.js",
  "scripts/pipeline/backfill-read.js",
];

test("sent and backfill persist through the exact-once mail capture store", () => {
  // Given pipeline persistence callers that capture API mail into SQLite.
  const sources = scripts.map((script) => readFileSync(script, "utf8"));

  // When their persistence dependencies are inspected.
  // Then both delegate to the atomic store rather than directly increment senders.
  for (const source of sources) {
    assert.match(source, /persistEmailAndSenderExactlyOnce/);
    assert.doesNotMatch(source, /prepareUpsertSender/);
  }
});

test("sent forces outbound capture and backfill retains its inbound ID fallback", () => {
  // Given the caller-specific pipeline source files.
  const sent = readFileSync("scripts/pipeline/fetch-sent.js", "utf8");
  const backfill = readFileSync("scripts/pipeline/backfill-read.js", "utf8");

  // When their exact-once capture arguments are inspected.
  // Then sent forces outbound direction, while backfill classifies and retains synthetic/api-mid fallback.
  assert.match(sent, /direction: "outbound"/);
  assert.match(backfill, /const messageId = msg\.messageId \|\| syntheticId\(msg\.subject, msg\.from, msg\.date\)/);
  assert.match(backfill, /if \(!msg\.mid\) msg\.mid = messageId/);
  assert.match(backfill, /const classification = classifyEmailDecision\(msg, \{ priorityRules \}\)/);
  assert.match(backfill, /direction: "inbound",\s*classification,/);
  assert.match(backfill, /direction: "inbound"/);
});
