import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  buildPipelinePathData,
  buildPipelineResultData,
} from "../src/services/pipeline-agent-result.js";

const runtimeHome = resolve("fixture-user", ".zymail");
const runtimeData = join(runtimeHome, "data");
const runtimePaths = {
  agentBrief: join(runtimeData, "agent-briefing.json"),
  obsidianOut: join(runtimeData, "obsidian-output"),
  obsidianArchive: join(runtimeData, "obsidian-archive"),
  agentAnalysis: join(runtimeData, "agent-analysis.json"),
  analysisInput: join(runtimeData, "agent-analysis-input.json"),
  analysisScaffold: join(runtimeData, "agent-analysis-scaffold.json"),
  artifactManifest: join(runtimeData, "agent-artifact-manifest.json"),
  actionItems: join(runtimeData, "action-items.json"),
  feishuCard: join(runtimeData, "feishu-card.json"),
  deployState: join(runtimeData, "deploy-state.json"),
};

test("pipeline paths expose runtime paths and portable ZYMAIL_HOME references", () => {
  const result = buildPipelinePathData(runtimePaths);

  assert.equal(result.paths.briefing, runtimePaths.agentBrief);
  assert.equal(result.path_refs.root, "ZYMAIL_HOME");
  assert.equal(result.path_refs.briefing, "data/agent-briefing.json");
  assert.equal(result.path_refs.output_dir, "data/obsidian-output");
  assert.equal(result.paths.analysis_input, runtimePaths.analysisInput);
  assert.equal(result.paths.analysis_scaffold, runtimePaths.analysisScaffold);
  assert.equal(result.path_refs.analysis_input, "data/agent-analysis-input.json");
  assert.equal(result.path_refs.analysis_scaffold, "data/agent-analysis-scaffold.json");
  assert.equal(result.paths.artifact_manifest, runtimePaths.artifactManifest);
  assert.equal(result.path_refs.artifact_manifest, "data/agent-artifact-manifest.json");
  assert.doesNotMatch(JSON.stringify(result.path_refs), /user-a|tmp/);
});

test("pipeline result data preserves committed cursor and normalized counts", () => {
  const result = buildPipelineResultData({
    phase: "mechanical",
    run: { runId: "daily-run-1", startIndex: 4, endIndex: 7, status: "ready" },
    briefing: {
      run_id: "daily-run-1",
      cursor: { start_exclusive: 4, end_inclusive: 7, committed: true },
      emails: [{ level: "P0" }, { level: "P1" }, { level: "P1" }],
    },
    steps: [{ name: "mechanical", status: "ready" }],
    runtimePaths,
  });

  assert.equal(result.pipeline, "daily");
  assert.equal(result.phase, "mechanical");
  assert.equal(result.run_id, "daily-run-1");
  assert.deepEqual(result.cursor, { start_exclusive: 4, end_inclusive: 7, committed: true });
  assert.deepEqual(result.counts, { total: 3, p0: 1, p1: 2, p2: 0 });
  assert.deepEqual(result.steps, [{ name: "mechanical", status: "ready" }]);
});
