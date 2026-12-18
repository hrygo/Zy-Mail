import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { validatePublishedArtifact } from "../scripts/validate-skill.js";

test("published artifact gate validates the source Skill and contract/version boundaries", () => {
  const report = validatePublishedArtifact({ releaseRoot: resolve(import.meta.dirname, "..") });
  assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  assert.equal(report.skill.ok, true);
  assert.equal(report.contracts.ok, true);
  assert.equal(report.forbidden_content.length, 0);
  assert.equal(report.sensitive_content.length, 0);
});
