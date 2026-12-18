import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyLegacyArtifact,
  scanLegacyArtifacts,
} from "../src/db/migrations/legacy-artifacts.js";

const v2Briefing = {
  schema_version: 2,
  pipeline: "daily",
  source: "local-db",
  run_id: "daily-2026-08-27",
  cursor: { start_exclusive: 0, end_inclusive: 1, committed: true },
  emails: [{ mail_index: 1, message_id: "m-1", level: "P2" }],
};

test("legacy artifact classification accepts valid v2 and rejects malformed values", () => {
  assert.equal(classifyLegacyArtifact("agent-briefing.json", v2Briefing), "v2");
  assert.equal(classifyLegacyArtifact(".briefing-snapshot.json", v2Briefing), "v2");
  assert.equal(classifyLegacyArtifact("agent-briefing.json", { schema_version: 1, emails: [] }), "legacy");
  assert.equal(classifyLegacyArtifact("patrol-state.json", { last_id: 12 }), "legacy");
  assert.equal(classifyLegacyArtifact("agent-briefing.json", { schema_version: 2, emails: "not-an-array" }), "invalid");
  assert.equal(classifyLegacyArtifact("unrelated.txt", "plain text"), "invalid");
});

test("scan reports legacy snapshots without deleting patrol state", () => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-legacy-artifacts-"));
  const patrolState = join(dir, "patrol-state.json");
  const oldBrief = join(dir, "agent-briefing.json");
  writeFileSync(patrolState, JSON.stringify({ last_id: 7 }));
  writeFileSync(oldBrief, JSON.stringify({ schema_version: 1, emails: [{ id: 1 }] }));
  writeFileSync(join(dir, "agent-analysis.json"), JSON.stringify({
    schema_version: 1,
    pipeline: "daily",
    run_id: "old-run",
    counts: { total: 0, p0: 0, p1: 0, p2: 0 },
    email_insights: [],
    action_items: [],
  }));
  const report = scanLegacyArtifacts({ dataDir: dir });
  const byName = Object.fromEntries(report.artifacts.map((artifact) => [artifact.name, artifact]));

  assert.equal(report.preserved.includes("patrol-state.json"), true);
  assert.equal(byName["agent-briefing.json"].classification, "legacy");
  assert.equal(byName["patrol-state.json"].preserved, true);
  assert.equal(existsSync(patrolState), true);
  assert.deepEqual(JSON.parse(readFileSync(patrolState, "utf8")), { last_id: 7 });
  rmSync(dir, { recursive: true, force: true });
});
