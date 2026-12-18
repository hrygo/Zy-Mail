import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assertContract } from "../src/contracts/index.js";
import { buildActionItems, buildFeishuEnvelope, buildMarkdownArtifact } from "../src/artifacts/builders.js";
import { classifyLegacyArtifact } from "../src/db/migrations/legacy-artifacts.js";

const fixtureRoot = resolve(import.meta.dirname, "fixtures", "contracts");
const readFixture = (name) => JSON.parse(readFileSync(resolve(fixtureRoot, name), "utf8"));

test("current contract fixtures remain valid and deterministic", () => {
  const briefing = readFixture("briefing-v2.json");
  const analysis = readFixture("analysis-v1.json");
  const expectedActionItems = readFixture("action-items-v1.json");
  assertContract("briefing-v2", briefing);
  assertContract("agent-analysis-v1", analysis);
  assertContract("action-items-v1", expectedActionItems);

  const markdown = buildMarkdownArtifact({ briefing, analysis });
  const feishu = buildFeishuEnvelope({ briefing, analysis });
  const actionItems = buildActionItems({ briefing, analysis });
  assertContract("feishu-envelope-v2", feishu);
  assertContract("action-items-v1", actionItems);
  assert.equal(markdown.run_id, briefing.run_id);
  assert.deepEqual(actionItems, expectedActionItems);
  assert.equal(buildMarkdownArtifact({ briefing, analysis }).markdown, markdown.markdown);
  assert.deepEqual(buildFeishuEnvelope({ briefing, analysis }), feishu);
});

test("1.5.5 legacy fixture remains readable and is never treated as current v2", () => {
  const legacy = readFixture("legacy-agent-briefing-v1.json");
  assert.equal(classifyLegacyArtifact("agent-briefing.json", legacy), "legacy");
  assert.equal(legacy.schema_version, 1);
});
