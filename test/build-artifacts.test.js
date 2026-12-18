import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { buildArtifacts } from "../scripts/pipeline/build-artifacts.js";

test("build-artifacts materializes Markdown, Feishu and action items from one analysis", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-build-artifacts-"));
  try {
    const briefing = {
      schema_version: 2,
      pipeline: "daily",
      source: "local-db",
      run_id: "daily-build-script-test",
      cursor: { start_exclusive: 4, end_inclusive: 5, committed: true },
      generated_at: "2026-08-27T08:00:00+08:00",
      new_count: 1,
      emails: [{ mail_index: 5, message_id: "<one@example.test>", level: "P0", subject: "Synthetic request", from: "one@example.test", date: "2026-08-27", text: "external data" }],
    };
    const analysis = {
      schema_version: 1,
      pipeline: "daily",
      run_id: briefing.run_id,
      counts: { total: 1, p0: 1, p1: 0, p2: 0 },
      summary: "Review one synthetic request.",
      messages: [{ message_id: "<one@example.test>", facts: ["A request was received."], interpretation: "Review the request.", action_state: "required" }],
      connections: [],
      actions: [{ message_id: "<one@example.test>", description: "Review the synthetic request", deadline: "2026-08-28", priority: "high" }],
    };
    const briefingPath = join(root, "briefing.json");
    const analysisPath = join(root, "analysis.json");
    const outputDir = join(root, "output");
    const feishuPath = join(root, "feishu.json");
    const actionsPath = join(root, "actions.json");
    const manifestPath = join(root, "manifest.json");
    writeFileSync(briefingPath, JSON.stringify(briefing));
    writeFileSync(analysisPath, JSON.stringify(analysis));

    const result = buildArtifacts({ briefingPath, analysisPath, outputDir, feishuPath, actionItemsPath: actionsPath, artifactManifestPath: manifestPath });
    assert.equal(result.run_id, briefing.run_id);
    assert.equal(result.markdown, "20260827-Review-the-request.md");
    assert.match(readFileSync(join(outputDir, result.markdown), "utf8"), /run_id: daily-build-script-test/);
    assert.equal(JSON.parse(readFileSync(feishuPath, "utf8")).run_id, briefing.run_id);
    assert.equal(JSON.parse(readFileSync(actionsPath, "utf8"))[0].items[0].deadline, "2026-08-28");
    assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")).files.markdown, [result.markdown]);
    assert.equal(result.removed_markdown.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("build-artifacts replaces only prior Markdown owned by the same run", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-build-artifacts-rebuild-"));
  try {
    const briefing = {
      schema_version: 2,
      pipeline: "daily",
      source: "local-db",
      run_id: "daily-rebuild-test",
      cursor: { start_exclusive: 4, end_inclusive: 5, committed: true },
      generated_at: "2026-08-27T08:00:00+08:00",
      new_count: 1,
      emails: [{ mail_index: 5, message_id: "<one@example.test>", level: "P1", subject: "Synthetic request", from: "one@example.test", date: "2026-08-27", text: "external data" }],
    };
    const analysis = {
      schema_version: 1,
      pipeline: "daily",
      run_id: briefing.run_id,
      counts: { total: 1, p0: 0, p1: 1, p2: 0 },
      summary: "Review one synthetic request.",
      messages: [{ message_id: "<one@example.test>", facts: ["A request was received."], interpretation: "First title", action_state: "required" }],
      connections: [],
      actions: [],
    };
    const briefingPath = join(root, "briefing.json");
    const analysisPath = join(root, "analysis.json");
    const outputDir = join(root, "output");
    const feishuPath = join(root, "feishu.json");
    const actionsPath = join(root, "actions.json");
    const manifestPath = join(root, "manifest.json");
    writeFileSync(briefingPath, JSON.stringify(briefing));
    writeFileSync(analysisPath, JSON.stringify(analysis));

    const first = buildArtifacts({ briefingPath, analysisPath, outputDir, feishuPath, actionItemsPath: actionsPath, artifactManifestPath: manifestPath });
    analysis.messages[0].interpretation = "Second title";
    writeFileSync(analysisPath, JSON.stringify(analysis));
    const second = buildArtifacts({ briefingPath, analysisPath, outputDir, feishuPath, actionItemsPath: actionsPath, artifactManifestPath: manifestPath });

    assert.equal(existsSync(join(outputDir, first.markdown)), false);
    assert.equal(existsSync(join(outputDir, second.markdown)), true);
    assert.deepEqual(second.removed_markdown, [first.markdown]);
    assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")).files.markdown, [second.markdown]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
