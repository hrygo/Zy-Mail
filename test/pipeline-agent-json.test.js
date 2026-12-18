import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { delimiter, join, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import {
  cleanupFixture,
  createCliFixture,
  createFakeLarkCli,
  insertInbound,
} from "./helpers/cli-fixtures.js";

const projectRoot = resolve(import.meta.dirname, "..");
const CLI = resolve(projectRoot, "bin/zy-mail.js");
const PIPELINE = resolve(projectRoot, "scripts/pipeline/run-all.js");

function writeJson(filePath, value) {
  writeFileSync(filePath, JSON.stringify(value, null, 2));
}

function stageDeployFixture({ feishu = false, blockedVault = false, stagedMarkdown = true } = {}) {
  const fixture = createCliFixture();
  const output = join(fixture.data, "obsidian-output");
  mkdirSync(output, { recursive: true });
  const messageId = "daily-deploy-1";
  const emailId = insertInbound(fixture.db, {
    message_id: messageId,
    subject: "Deploy test",
    date: "2026-08-12T08:00:00+08:00",
  });
  const runId = "daily-run-1";
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, created_at)
    VALUES (?, 'daily', 0, ?, 1, 'ready', ?)`)
    .run(runId, emailId, "2026-08-12T08:00:00+08:00");
  fixture.db.close();

  const vault = join(fixture.home, "vault");
  const vaultSetting = blockedVault
    ? join(fixture.home, "blocked-vault")
    : vault;
  if (blockedVault) writeFileSync(vaultSetting, "not a directory");
  const configLines = [
    "[obsidian]",
    `vault_path = ${JSON.stringify(vaultSetting)}`,
    "daily_digest = true",
  ];
  if (feishu) {
    configLines.push("", "[user]", 'feishu_open_id = "ou_test"');
  }
  writeFileSync(join(fixture.home, "config.toml"), `${configLines.join("\n")}\n`);

  if (stagedMarkdown) writeFileSync(join(output, "20260812-digest.md"), [
    "---",
    "type: email-digest",
    "source: local-db",
    `run_id: ${runId}`,
    "index_start: 0",
    `index_end: ${emailId}`,
    `email_ids: [${JSON.stringify(messageId)}]`,
    "date: 20260812",
    "p0: 0",
    "p1: 1",
    "p2: 0",
    "---",
    "# Deploy test",
    "",
  ].join("\n"));
  writeJson(join(fixture.data, "agent-briefing.json"), {
    schema_version: 2,
    pipeline: "daily",
    source: "local-db",
    run_id: runId,
    cursor: { start_exclusive: 0, end_inclusive: emailId, committed: true },
    meta: { date: "2026-08-12" },
    emails: [{ mail_index: emailId, message_id: messageId, level: "P1" }],
  });
  writeJson(join(output, ".briefing-snapshot.json"), {
    schema_version: 2,
    pipeline: "daily",
    source: "local-db",
    run_id: runId,
    cursor: { start_exclusive: 0, end_inclusive: emailId, committed: true },
    meta: { date: "2026-08-12" },
    emails: [{ mail_index: emailId, message_id: messageId, level: "P1" }],
  });
  writeJson(join(fixture.data, "action-items.json"), []);

  if (feishu) {
    const { fakeBin } = createFakeLarkCli(fixture.home, [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'fs.appendFileSync(path.join(process.env.ZYMAIL_HOME, "lark-calls"), process.argv.slice(2).join(" ") + "\\n");',
      'const command = process.argv[2];',
      'if (command === "auth") console.log(JSON.stringify({ identities: { user: { openId: "ou_test" } } }));',
      'if (command === "task") console.log(JSON.stringify({ ok: true, data: { items: [] } }));',
      'if (process.argv.includes("+messages-send") && process.env.FAKE_SEND_WITHOUT_ID !== "1") console.log(JSON.stringify({ ok: true, data: { message_id: "om_legacy_receipt" } }));',
      'if (process.argv.includes("+messages-send") && process.env.FAKE_SEND_WITHOUT_ID === "1") console.log(JSON.stringify({ ok: true, data: {} }));',
      'if (process.argv.includes("+messages-mget")) console.log(JSON.stringify({ ok: true, data: { items: [{ message_id: "om_legacy_receipt" }] } }));',
    ].join("\n"));
    writeJson(join(fixture.data, "feishu-card.json"), {
      schema_version: 2,
      pipeline: "daily",
      source: "agent-analysis",
      run_id: runId,
      counts: { total: 1, p0: 0, p1: 1, p2: 0 },
      summary: "Deploy test",
      conclusions: ["Deploy test"],
      card: { schema: "2.0", header: { title: { content: "Deploy test" } }, elements: [] },
    });
    fixture.fakeBin = fakeBin;
  }
  return fixture;
}

function runAgentDeploy(home, fakeBin = "", { publicEntry = false, env = {} } = {}) {
  const args = publicEntry ? [CLI, "deploy", "--agent-json"] : [PIPELINE, "--deploy", "2026-08-12"];
  return spawnSync(process.execPath, args, {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      ZYMAIL_HOME: home,
      ZYMAIL_AGENT_JSON: "1",
      ZYMAIL_COMMAND: "deploy",
      ZYMAIL_TEST_NOW: "2026-08-12T09:00:00+08:00",
      ...(fakeBin ? { PATH: `${fakeBin}${delimiter}${process.env.PATH || ""}` } : {}),
      ...env,
    },
    encoding: "utf8",
  });
}

function readPipelineStatus(home, runId) {
  const dbPath = join(home, "data", "mail.db");
  const db = createDatabase(dbPath);
  const status = db.prepare("SELECT status FROM pipeline_runs WHERE run_id = ?").get(runId)?.status;
  db.close();
  return status;
}

test("public daily agent mode returns one portable structured result", () => {
  const fixture = createCliFixture();
  insertInbound(fixture.db, {
    message_id: "daily-agent-1",
    subject: "Daily",
    date: "2026-08-27T08:00:00+08:00",
  });
  fixture.db.close();

  const result = spawnSync(process.execPath, [CLI, "daily", "2026-08-27", "--agent-json"], {
    cwd: projectRoot,
    env: { ...process.env, NODE_ENV: "test", ZYMAIL_HOME: fixture.home },
    encoding: "utf8",
  });

  try {
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.schema_version, 1);
    assert.equal(envelope.product, "zy-mail");
    assert.equal(envelope.command, "daily");
    assert.equal(envelope.code, "DAILY_BRIEFING_READY");
    assert.equal(envelope.data.paths.briefing, join(fixture.home, "data", "agent-briefing.json"));
    assert.equal(envelope.data.paths.analysis_input, join(fixture.home, "data", "agent-analysis-input.json"));
    assert.equal(envelope.data.paths.analysis_scaffold, join(fixture.home, "data", "agent-analysis-scaffold.json"));
    assert.equal(envelope.data.paths.artifact_manifest, join(fixture.home, "data", "agent-artifact-manifest.json"));
    assert.equal(envelope.data.path_refs.root, "ZYMAIL_HOME");
    assert.equal(envelope.data.path_refs.briefing, "data/agent-briefing.json");
    assert.equal(envelope.data.cursor.committed, true);
    assert.equal(envelope.data.counts.total, 1);
    assert.equal(existsSync(envelope.data.paths.analysis_input), true);
    assert.equal(existsSync(envelope.data.paths.analysis_scaffold), true);
    assert.deepEqual(envelope.data.phase_events.map((event) => event.event_name), [
      "daily_started",
      "briefing_ready",
    ]);
    assert.doesNotMatch(result.stdout, /=== Email Pipeline/);
    assert.match(result.stderr, /Email Pipeline|Phase 1|briefing/i);
  } finally {
    cleanupFixture(fixture);
  }
});

test("Agent deploy failure reports steps and preserves completion state", () => {
  const fixture = stageDeployFixture({ blockedVault: true });
  const result = runAgentDeploy(fixture.home);

  try {
    assert.notEqual(result.status, 0);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.retryable, false);
    assert.equal(envelope.data.steps.find((step) => step.name === "obsidian").status, "failed");
    assert.equal(existsSync(join(fixture.data, "obsidian-output", "20260812-digest.md")), true);
    assert.equal(existsSync(join(fixture.data, "deploy-state.json")), false);
    assert.equal(readPipelineStatus(fixture.home, "daily-run-1"), "ready");
  } finally {
    cleanupFixture(fixture);
  }
});

test("stale same-day state cannot hide malformed current analysis or send Feishu", () => {
  const fixture = stageDeployFixture({ feishu: true, stagedMarkdown: false });
  writeJson(join(fixture.data, "deploy-state.json"), {
    "2026-08-12": { status: "done", run_id: "old-daily-run" },
  });
  writeJson(join(fixture.data, "agent-analysis.json"), {
    schema_version: 1,
    pipeline: "daily",
    run_id: "daily-run-1",
    counts: { total: 1, p0: 0, p1: 1, p2: 0 },
    summary: "Malformed analysis fixture",
    messages: [{
      message_id: "daily-deploy-1",
      facts: ["A message exists."],
      interpretation: "Review it.",
      action_state: "proposed",
    }],
    connections: [],
    actions: [],
  });

  const result = runAgentDeploy(fixture.home, fixture.fakeBin);

  try {
    assert.notEqual(result.status, 0);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.status, "failed");
    assert.notEqual(envelope.code, "DEPLOY_ALREADY_DONE");
    assert.equal(existsSync(join(fixture.home, "lark-calls")), false);
    assert.equal(readPipelineStatus(fixture.home, "daily-run-1"), "ready");
  } finally {
    cleanupFixture(fixture);
  }
});

test("historical legacy deployment is local-only before any new business effect", t => {
  const fixture = stageDeployFixture({ feishu: true });
  t.after(() => cleanupFixture(fixture));
  const result = runAgentDeploy(fixture.home, fixture.fakeBin, {
    publicEntry: true, env: { ZYMAIL_TEST_NOW: "2026-08-13T09:00:00+08:00" },
  });
  assert.notEqual(result.status, 0);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.code, "DAILY_LEGACY_HISTORICAL_LOCAL_ONLY");
  assert.equal(envelope.data.run_id, "daily-run-1");
  assert.equal(envelope.data.report_date, "2026-08-12");
  assert.deepEqual(envelope.next_action.args, ["verify", "--run-id", "daily-run-1"]);
  assert.equal(existsSync(join(fixture.home, "lark-calls")), false);
  assert.equal(existsSync(join(fixture.data, "deploy-state.json")), false);
  assert.equal(readPipelineStatus(fixture.home, "daily-run-1"), "ready");
  assert.equal(existsSync(join(fixture.data, "obsidian-output", "20260812-digest.md")), true);
});

test("same-day legacy Feishu send persists the original receipt for cross-day readback", () => {
  const fixture = stageDeployFixture({ feishu: true });
  const result = runAgentDeploy(fixture.home, fixture.fakeBin);

  try {
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.status, "sent_unverified");
    assert.equal(envelope.data.steps.find((step) => step.name === "feishu_send").status, "sent_unverified");
    assert.equal(envelope.side_effects.remote_read, true);
    assert.equal(envelope.side_effects.remote_write, true);
    assert.equal(envelope.side_effects.external_notification, true);
    assert.equal(envelope.next_action.code, "VERIFY_FEISHU_DELIVERY");
    assert.deepEqual(envelope.next_action.args, ["--reconcile", "daily-run-1"]);
    assert.equal(envelope.data.notification.message_id, "om_legacy_receipt");
    assert.equal(readPipelineStatus(fixture.home, "daily-run-1"), "completed");
    const state = JSON.parse(readFileSync(join(fixture.data, "deploy-state.json"), "utf8"));
    assert.equal(state["2026-08-12"].run_id, "daily-run-1");
    const verified = spawnSync(process.execPath, [CLI, "send-feishu", "--reconcile", "daily-run-1", "--agent-json"], {
      env: { ...process.env, NODE_ENV: "test", ZYMAIL_HOME: fixture.home,
        ZYMAIL_TEST_NOW: "2026-08-13T09:00:00+08:00", PATH: `${fixture.fakeBin}${delimiter}${process.env.PATH}` },
      encoding: "utf8",
    });
    assert.equal(verified.status, 0, verified.stderr || verified.stdout);
    const readback = JSON.parse(verified.stdout);
    assert.equal(readback.code, "FEISHU_DELIVERY_CONFIRMED");
    assert.equal(readback.data.pipeline, "daily");
    assert.equal(readback.data.report_date, "2026-08-12");
    assert.equal(readback.data.message_id, "om_legacy_receipt");
    assert.equal(readback.side_effects.local_write, false);
    assert.equal(readback.side_effects.external_notification, false);
    const log = readFileSync(join(fixture.home, "lark-calls"), "utf8");
    assert.equal((log.match(/\+messages-send/g) || []).length, 1);
    assert.equal((log.match(/\+messages-mget/g) || []).length, 1);
  } finally {
    cleanupFixture(fixture);
  }
});

test("legacy deploy with no readable provider receipt exposes no resubmit action", t => {
  const fixture = stageDeployFixture({ feishu: true });
  t.after(() => cleanupFixture(fixture));
  const first = runAgentDeploy(fixture.home, fixture.fakeBin, { env: { FAKE_SEND_WITHOUT_ID: "1" } });
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const deployed = JSON.parse(first.stdout);
  assert.equal(deployed.code, "DEPLOY_NOTIFICATION_UNCONFIRMABLE");
  assert.equal(deployed.data.notification.state, "unconfirmable");
  assert.equal(deployed.next_action, null);
  const checked = spawnSync(process.execPath, [CLI, "send-feishu", "--reconcile", "daily-run-1", "--agent-json"], {
    env: { ...process.env, NODE_ENV: "test", ZYMAIL_HOME: fixture.home,
      ZYMAIL_TEST_NOW: "2026-08-13T09:00:00+08:00", PATH: `${fixture.fakeBin}${delimiter}${process.env.PATH}` },
    encoding: "utf8",
  });
  const readback = JSON.parse(checked.stdout);
  assert.equal(readback.code, "FEISHU_DELIVERY_UNCONFIRMABLE");
  assert.equal(readback.next_action, null);
  assert.equal(readback.side_effects.remote_read, false);
  const log = readFileSync(join(fixture.home, "lark-calls"), "utf8");
  assert.equal((log.match(/\+messages-send/g) || []).length, 1);
  assert.doesNotMatch(log, /\+messages-mget/);
});
