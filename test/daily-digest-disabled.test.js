import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { buildAnalysisScaffold, buildDailyAnalysisPack } from "../src/services/daily-analysis-pack.js";
import { cleanupFixture, createCliFixture, insertInbound } from "./helpers/cli-fixtures.js";

const projectRoot = resolve(import.meta.dirname, "..");

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function markdownFiles(directory) {
  return existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".md")) : [];
}

function seedDailyRun(fixture, { digestLine = "" } = {}) {
  const emailId = insertInbound(fixture.db, {
    message_id: "digest-off-mail",
    subject: "Digest off",
    date: "2026-08-12T08:00:00+08:00",
  });
  const runId = "daily-digest-off";
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, created_at)
    VALUES (?, 'daily', 0, ?, 1, 'ready', ?)`)
    .run(runId, emailId, "2026-08-12T08:00:00+08:00");
  fixture.db.close();

  const output = join(fixture.data, "obsidian-output");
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
      message_id: "digest-off-mail",
      level: "P1",
      subject: "Digest off",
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
    summary: "Digest off summary",
    messages: [{
      message_id: "digest-off-mail",
      facts: ["One message is waiting."],
      interpretation: "No vault note is expected",
      action_state: "none",
    }],
    connections: [],
    actions: [],
  };
  writeJson(join(fixture.data, "agent-briefing.json"), briefing);
  writeJson(join(fixture.data, "agent-analysis.json"), analysis);
  writeJson(join(fixture.data, "agent-analysis-input.json"), buildDailyAnalysisPack(briefing));
  writeJson(join(fixture.data, "agent-analysis-scaffold.json"), buildAnalysisScaffold(briefing));
  writeJson(join(output, ".briefing-snapshot.json"), briefing);
  writeFileSync(
    join(fixture.home, "config.toml"),
    `[obsidian]\nvault_path = ${JSON.stringify(join(fixture.home, "vault"))}\n${digestLine}`,
  );
  return { runId, output };
}

test("a configured Vault still produces no daily digest by default", () => {
  const fixture = createCliFixture();
  try {
    const { output } = seedDailyRun(fixture);

    const result = spawnSync(process.execPath, [
      join(projectRoot, "scripts/pipeline/run-all.js"), "--deploy", "2026-08-12",
    ], {
      cwd: projectRoot,
      env: { ...process.env, ZYMAIL_TEST_NOW: "2026-08-12T09:00:00+08:00", NODE_ENV: "test", ZYMAIL_HOME: fixture.home },
      encoding: "utf8",
    });

    assert.equal(result.status, 0, result.stderr);
    // No Markdown is staged, archived, or written into the Vault.
    assert.deepEqual(markdownFiles(output), []);
    assert.deepEqual(markdownFiles(join(fixture.data, "obsidian-archive")), []);
    assert.equal(existsSync(join(fixture.home, "vault")), false);
    // The manifest records an empty Markdown list for this run.
    const manifest = JSON.parse(readFileSync(join(fixture.data, "agent-artifact-manifest.json"), "utf8"));
    assert.deepEqual(manifest.files.markdown, []);
    // Deployment still completes and archives the cursor window.
    const deployState = JSON.parse(readFileSync(join(fixture.data, "deploy-state.json"), "utf8"));
    assert.equal(deployState["2026-08-12"].status, "done");
  } finally {
    cleanupFixture(fixture);
    if (existsSync(fixture.home)) rmSync(fixture.home, { recursive: true, force: true });
  }
});

test("daily_digest = true restores the Markdown digest and the Vault write", () => {
  const fixture = createCliFixture();
  try {
    const { output } = seedDailyRun(fixture, { digestLine: "daily_digest = true\n" });

    const result = spawnSync(process.execPath, [
      join(projectRoot, "scripts/pipeline/run-all.js"), "--deploy", "2026-08-12",
    ], {
      cwd: projectRoot,
      env: { ...process.env, ZYMAIL_TEST_NOW: "2026-08-12T09:00:00+08:00", NODE_ENV: "test", ZYMAIL_HOME: fixture.home },
      encoding: "utf8",
    });

    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(readFileSync(join(fixture.data, "agent-artifact-manifest.json"), "utf8"));
    assert.equal(manifest.files.markdown.length, 1);
    assert.equal(existsSync(join(output, manifest.files.markdown[0])), false);
    assert.equal(
      existsSync(join(fixture.home, "vault", "3-Resources", "邮件", manifest.files.markdown[0])),
      true,
    );
  } finally {
    cleanupFixture(fixture);
    if (existsSync(fixture.home)) rmSync(fixture.home, { recursive: true, force: true });
  }
});
