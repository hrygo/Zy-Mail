import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { cleanupFixture, createCliFixture, insertInbound, readJson } from "./helpers/cli-fixtures.js";

const projectRoot = resolve(import.meta.dirname, "..");
const pipelineEntry = process.env.ZYMAIL_ISOLATION_PIPELINE_ENTRY || "scripts/pipeline/run-all.js";

function daily(fixture, date, { mechanical = true, now = `${date}T09:00:00+08:00` } = {}) {
  const result = spawnSync(process.execPath, [
    pipelineEntry, ...(mechanical ? ["--mechanical"] : []), date,
  ], {
    cwd: projectRoot,
    env: {
      ...process.env, NODE_ENV: "test", ZYMAIL_HOME: fixture.home,
      ZYMAIL_TEST_NOW: now, ZYMAIL_AGENT_JSON: "1", ZYMAIL_COMMAND: "daily",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function runFixture(fixture, args, date = "2026-08-27") {
  const result = spawnSync(process.execPath, args, {
    cwd: projectRoot,
    env: { ...process.env, NODE_ENV: "test", ZYMAIL_HOME: fixture.home, ZYMAIL_TEST_NOW: `${date}T09:00:00+08:00` },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

function submitAnalysis(fixture, briefing) {
  const scaffold = readJson(join(fixture.data, "agent-analysis-scaffold.json"));
  const analysis = { ...scaffold, summary: "Current window only.",
    messages: scaffold.messages.map((mail, index) => ({ ...mail,
      facts: [briefing.emails[index].text || "No body evidence."], interpretation: "Current window only.",
      action_state: "none", knowledge_assessment: { decision: "not_reusable", reason: "One-time test message." },
    })), connections: [], actions: [], knowledge_proposals: [],
  };
  const request = join(fixture.home, "analysis-request.json");
  writeFileSync(request, JSON.stringify({ run_id: briefing.run_id, analysis }));
  runFixture(fixture, ["bin/zy-mail.js", "pipeline", "analysis-submit", "--input", request, "--agent-json"], briefing.meta.date);
}

function stage(fixture, briefing, {
  cursor = briefing.cursor, markdownRunId = briefing.run_id, manifestPatch = {},
} = {}) {
  writeFileSync(join(fixture.home, "config.toml"),
    `[obsidian]\nvault_path = "${join(fixture.home, "vault")}"\ndaily_digest = true\n`);
  submitAnalysis(fixture, briefing);
  runFixture(fixture, ["scripts/pipeline/build-artifacts.js"], briefing.meta.date);
  const manifest = readJson(join(fixture.data, "agent-artifact-manifest.json"));
  manifest.cursor = cursor;
  Object.assign(manifest, manifestPatch);
  writeFileSync(join(fixture.data, "agent-artifact-manifest.json"), JSON.stringify(manifest));
  const filename = manifest.files.markdown[0];
  if (markdownRunId !== briefing.run_id) {
    const path = join(fixture.data, "obsidian-output", filename);
    writeFileSync(path, readFileSync(path, "utf8").replace(`run_id: ${briefing.run_id}`, `run_id: ${markdownRunId}`));
  }
  return filename;
}

for (const hasNewMail of [true, false]) {
  test(`previous ready daily run does not block a new ${hasNewMail ? "nonempty" : "empty"} day`, () => {
    const fixture = createCliFixture();
    try {
      const oldId = insertInbound(fixture.db, { message_id: "previous-mail" });
      fixture.db.close();
      daily(fixture, "2026-08-26");
      const oldBriefing = readJson(join(fixture.data, "agent-briefing.json"));
      stage(fixture, oldBriefing);
      writeFileSync(join(fixture.home, "config.toml"),
        `[obsidian]\nvault_path = "${join(fixture.home, "vault")}"\ndaily_digest = true\n`);
      const db = createDatabase(join(fixture.data, "mail.db"));
      const newId = hasNewMail ? insertInbound(db, { message_id: "today-mail" }) : oldId;
      db.close();

      const receipt = daily(fixture, "2026-08-27", { mechanical: false });
      const current = readJson(join(fixture.data, "agent-briefing.json"));
      assert.notEqual(current.run_id, oldBriefing.run_id);
      assert.equal(current.meta.date, "2026-08-27");
      assert.deepEqual(current.cursor, {
        start_exclusive: oldId, end_inclusive: newId, committed: true,
      });
      assert.deepEqual(current.emails.map(mail => mail.message_id), hasNewMail ? ["today-mail"] : []);
      assert.notEqual(receipt.code, "DAILY_OUTPUT_STAGED");
      const verifyDb = createDatabase(join(fixture.data, "mail.db"));
      assert.equal(verifyDb.prepare("SELECT status FROM pipeline_runs WHERE run_id = ?")
        .get(oldBriefing.run_id).status, "ready");
      assert.equal(verifyDb.prepare("SELECT committed_index FROM pipeline_cursors WHERE pipeline = 'patrol'")
        .get().committed_index, 0);
      verifyDb.close();
    } finally {
      cleanupFixture(fixture);
    }
  });
}

for (const mismatch of ["run", "pipeline", "cursor", "counts", "markdown", "analysis_hash", "context_fingerprint", "evidence_hash", "none"]) {
  test(`same-day staged output requires matching run and cursor (${mismatch})`, () => {
    const fixture = createCliFixture();
    try {
      insertInbound(fixture.db, { message_id: "same-day-mail" });
      fixture.db.close();
      daily(fixture, "2026-08-27");
      const briefing = readJson(join(fixture.data, "agent-briefing.json"));
      stage(fixture, briefing, {
        cursor: mismatch === "cursor" ? { ...briefing.cursor, end_inclusive: 100 } : briefing.cursor,
        markdownRunId: mismatch === "markdown" ? "another-run" : briefing.run_id,
        manifestPatch: mismatch === "run" ? { run_id: "another-run" }
          : mismatch === "pipeline" ? { pipeline: "patrol" }
            : mismatch === "counts" ? { counts: { total: 2, p0: 0, p1: 0, p2: 2 } }
              : ["analysis_hash", "context_fingerprint", "evidence_hash"].includes(mismatch) ? { [mismatch]: "tampered" } : {},
      });
      writeFileSync(join(fixture.home, "config.toml"),
        `[obsidian]\nvault_path = "${join(fixture.home, "vault")}"\ndaily_digest = true\n`);
      const receipt = daily(fixture, "2026-08-27");
      assert.equal(readJson(join(fixture.data, "agent-briefing.json")).run_id, briefing.run_id);
      assert.equal(receipt.code, mismatch === "none" ? "DAILY_OUTPUT_STAGED" : "DAILY_BRIEFING_READY");
    } finally {
      cleanupFixture(fixture);
    }
  });
}

test("missing briefing recovery uses the Shanghai date of the committed run", () => {
  const fixture = createCliFixture();
  try {
    fixture.db.prepare(`INSERT INTO pipeline_runs
      (run_id, pipeline, start_index, end_index, input_count, status, created_at)
      VALUES ('midnight-run', 'daily', 0, 0, 0, 'ready', '2026-08-26T16:01:00Z')`).run();
    fixture.db.prepare(`UPDATE pipeline_cursors SET last_run_id = 'midnight-run'
      WHERE pipeline = 'daily'`).run();
    fixture.db.close();
    daily(fixture, "2026-08-27");
    assert.equal(readJson(join(fixture.data, "agent-briefing.json")).run_id, "midnight-run");
  } finally {
    cleanupFixture(fixture);
  }
});

test("new deployment builds its own artifacts despite older staged Markdown", () => {
  const fixture = createCliFixture();
  try {
    insertInbound(fixture.db, { message_id: "old-deployment-mail" });
    fixture.db.close();
    daily(fixture, "2026-08-26");
    const oldBriefing = readJson(join(fixture.data, "agent-briefing.json"));
    const oldFilename = stage(fixture, oldBriefing);
    const oldMarkdown = join(fixture.data, "obsidian-output", oldFilename);
    const oldContent = readFileSync(oldMarkdown, "utf8");
    const db = createDatabase(join(fixture.data, "mail.db"));
    insertInbound(db, { message_id: "new-deployment-mail", text_body: "New deployment fact." });
    db.close();
    const vault = join(fixture.home, "vault");
    writeFileSync(join(fixture.home, "config.toml"),
      `[obsidian]\nvault_path = "${vault}"\ndaily_digest = true\n`);
    daily(fixture, "2026-08-27");
    const briefing = readJson(join(fixture.data, "agent-briefing.json"));
    submitAnalysis(fixture, briefing);
    const result = spawnSync(process.execPath, [
      pipelineEntry, "--deploy", "2026-08-27",
    ], {
      cwd: projectRoot,
      env: { ...process.env, ZYMAIL_TEST_NOW: "2026-08-27T09:00:00+08:00", NODE_ENV: "test", ZYMAIL_HOME: fixture.home },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const manifest = readJson(join(fixture.data, "agent-artifact-manifest.json"));
    assert.equal(manifest.run_id, briefing.run_id);
    assert.equal(manifest.files.markdown.length, 1);
    assert.equal(existsSync(join(vault, "3-Resources", "邮件", manifest.files.markdown[0])), true);
    assert.equal(readFileSync(oldMarkdown, "utf8"), oldContent);
  } finally {
    cleanupFixture(fixture);
  }
});

test("sealed v2 historical legacy artifacts remain available for local verification", t => {
  const fixture = createCliFixture();
  t.after(() => cleanupFixture(fixture));
  insertInbound(fixture.db, { text_body: "Historical sealed analysis fixture." });
  daily(fixture, "2026-08-26");
  const briefing = readJson(join(fixture.data, "agent-briefing.json"));
  assert.equal(briefing.analysis_contract, "agent-analysis-v2");
  const filename = stage(fixture, briefing);
  const artifact = join(fixture.data, "obsidian-output", filename);
  const staged = readFileSync(artifact, "utf8");
  const result = spawnSync(process.execPath, ["bin/zy-mail.js", "deploy", "--agent-json"], {
    cwd: projectRoot,
    env: { ...process.env, NODE_ENV: "test", ZYMAIL_HOME: fixture.home, ZYMAIL_TEST_NOW: "2026-08-27T09:00:00+08:00" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0, result.stderr);
  const noDeploy = JSON.parse(result.stdout);
  assert.equal(noDeploy.code, "DAILY_LEGACY_HISTORICAL_LOCAL_ONLY");
  assert.equal(noDeploy.data.report_date, "2026-08-26");
  assert.equal(noDeploy.data.run_id, briefing.run_id);
  assert.equal(noDeploy.side_effects.external_notification, false);
  assert.equal(existsSync(join(fixture.data, "deploy-state.json")), false);
  assert.equal(readFileSync(artifact, "utf8"), staged);
  const verify = runFixture(fixture, ["bin/zy-mail.js", noDeploy.next_action.command, ...noDeploy.next_action.args, "--agent-json"]);
  assert.equal(JSON.parse(verify.stdout).code, "PIPELINE_VERIFICATION_READY");
});
