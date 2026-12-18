import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import test from "node:test";

import { buildArtifacts } from "../scripts/pipeline/build-artifacts.js";
import { buildAnalysisScaffold, buildDailyAnalysisPack } from "../src/services/daily-analysis-pack.js";
import { cleanupFixture, createCliFixture, insertInbound } from "./helpers/cli-fixtures.js";

const projectRoot = resolve(import.meta.dirname, "..");
const PIPELINE = resolve(projectRoot, "scripts/pipeline/run-all.js");

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

test("manifest-bound deployment ignores unrelated staged Markdown and archives only its run", () => {
  const fixture = createCliFixture();
  try {
    const emailId = insertInbound(fixture.db, {
      message_id: "manifest-deploy-mail",
      subject: "Manifest deployment",
      date: "2026-08-12T08:00:00+08:00",
    });
    const runId = "daily-manifest-deploy";
    fixture.db.prepare(`INSERT INTO pipeline_runs
      (run_id, pipeline, start_index, end_index, input_count, status, created_at)
      VALUES (?, 'daily', 0, ?, 1, 'ready', ?)`)
      .run(runId, emailId, "2026-08-12T08:00:00+08:00");
    fixture.db.close();

    const output = join(fixture.data, "obsidian-output");
    const archive = join(fixture.data, "obsidian-archive");
    mkdirSync(output, { recursive: true });
    const briefing = {
      schema_version: 2,
      pipeline: "daily",
      source: "local-db",
      run_id: runId,
      cursor: { start_exclusive: 0, end_inclusive: emailId, committed: true },
      generated_at: "2026-08-12T08:00:00+08:00",
      new_count: 1,
      meta: { date: "2026-08-12", total: 1 },
      emails: [{
        mail_index: emailId,
        message_id: "manifest-deploy-mail",
        level: "P1",
        subject: "Manifest deployment",
        from: "sender@example.com",
        date: "2026-08-12",
        text: "body",
      }],
    };
    const analysis = {
      schema_version: 1,
      pipeline: "daily",
      run_id: runId,
      counts: { total: 1, p0: 0, p1: 1, p2: 0 },
      summary: "Manifest deployment summary",
      messages: [{
        message_id: "manifest-deploy-mail",
        facts: ["A deployment test message exists."],
        interpretation: "Manifest-bound digest",
        action_state: "none",
      }],
      connections: [],
      actions: [],
    };
    const briefingPath = join(fixture.data, "agent-briefing.json");
    const analysisPath = join(fixture.data, "agent-analysis.json");
    const actionItemsPath = join(fixture.data, "action-items.json");
    const feishuPath = join(fixture.data, "feishu-card.json");
    const manifestPath = join(fixture.data, "agent-artifact-manifest.json");
    writeJson(briefingPath, briefing);
    writeJson(analysisPath, analysis);
    writeJson(join(fixture.data, "agent-analysis-input.json"), buildDailyAnalysisPack(briefing));
    writeJson(join(fixture.data, "agent-analysis-scaffold.json"), buildAnalysisScaffold(briefing));
    const built = buildArtifacts({ briefingPath, analysisPath, outputDir: output, feishuPath, actionItemsPath, artifactManifestPath: manifestPath });
    writeFileSync(join(output, "20260812-unrelated.md"), [
      "---",
      "type: email-digest",
      "source: local-db",
      "run_id: unrelated-run",
      "index_start: 0",
      `index_end: ${emailId}`,
      "email_ids: [unrelated]",
      "date: 20260812",
      "p0: 0",
      "p1: 0",
      "p2: 1",
      "---",
      "# Unrelated",
      "",
    ].join("\n"));
    writeJson(join(output, ".briefing-snapshot.json"), briefing);
    writeFileSync(
      join(fixture.home, "config.toml"),
      `[obsidian]\nvault_path = ${JSON.stringify(join(fixture.home, "vault"))}\ndaily_digest = true\n`,
    );

    const result = spawnSync(process.execPath, [PIPELINE, "--deploy", "2026-08-12"], {
      cwd: projectRoot,
      env: { ...process.env, ZYMAIL_TEST_NOW: "2026-08-12T09:00:00+08:00", NODE_ENV: "test", ZYMAIL_HOME: fixture.home },
      encoding: "utf8",
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(fixture.data, "obsidian-archive", built.markdown)), true);
    assert.equal(existsSync(join(output, built.markdown)), false);
    assert.equal(existsSync(join(output, "20260812-unrelated.md")), true);
    assert.equal(existsSync(join(fixture.home, "vault", "3-Resources", "邮件", built.markdown)), true);
    assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).run_id, runId);
  } finally {
    cleanupFixture(fixture);
    if (existsSync(fixture.home)) rmSync(fixture.home, { recursive: true, force: true });
  }
});
