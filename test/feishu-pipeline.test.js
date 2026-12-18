import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import {
  cleanupFixture,
  createCliFixture,
  createFakeLarkCli,
  runNodeCli,
} from "./helpers/cli-fixtures.js";

const projectRoot = resolve(import.meta.dirname, "..");

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2));
}

test("Feishu card generator preserves the Agent card for the same run", () => {
  const fixture = createCliFixture();
  const cardPath = join(fixture.data, "feishu-card.json");
  const card = {
    schema_version: 2,
    pipeline: "daily",
    source: "agent-analysis",
    run_id: "daily-run-1",
    counts: { total: 2, p0: 1, p1: 1, p2: 0 },
    summary: "同一轮 Agent 结论",
    conclusions: ["同一轮 Agent 结论"],
    card: {
      schema: "2.0",
      header: { title: { content: "同一轮日报" } },
      elements: [],
    },
  };
  writeJson(cardPath, card);
  const result = runNodeCli(fixture.home, ["scripts/pipeline/feishu-card.js"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(cardPath, "utf8")), card);
  assert.match(result.stdout, /Agent.*card|Agent.*卡片/);
  cleanupFixture(fixture);
});

test("deploy rejects an Agent card whose run_id differs from the staged briefing", () => {
  const fixture = createCliFixture();
  const vault = join(fixture.home, "vault");
  const output = join(fixture.data, "obsidian-output");
  mkdirSync(output, { recursive: true });
  writeFileSync(join(fixture.home, "config.toml"), [
    "[user]",
    'feishu_open_id = "ou_test"',
    "[obsidian]",
    `vault_path = ${JSON.stringify(vault)}`,
    'email_dir = "3-Resources/邮件"',
    "daily_digest = true",
  ].join("\n") + "\n");
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, created_at)
    VALUES (?, 'daily', 0, 0, 0, 'ready', ?)`)
    .run("daily-run-1", "2026-08-27T08:00:00+08:00");
  fixture.db.close();
  writeFileSync(join(output, "20260827-digest.md"), "---\ntype: email-digest\nsource: local-db\nrun_id: daily-run-1\nindex_start: 0\nindex_end: 0\nemail_ids: []\n---\n");
  writeJson(join(output, ".briefing-snapshot.json"), {
    schema_version: 2,
    source: "local-db",
    pipeline: "daily",
    run_id: "daily-run-1",
    cursor: { start_exclusive: 0, end_inclusive: 0, committed: true },
    emails: [],
  });
  writeJson(join(fixture.data, "feishu-card.json"), {
    schema_version: 2,
    source: "agent-analysis",
    pipeline: "daily",
    run_id: "different-run",
    card: { schema: "2.0", header: { title: { content: "wrong" } }, elements: [] },
  });

  const result = runNodeCli(fixture.home, ["scripts/pipeline/run-all.js", "--deploy", "2026-08-27"]);
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(join(output, "20260827-digest.md"), "utf8").includes("daily-run-1"), true);
  cleanupFixture(fixture);
});

test("send-feishu preserves same-day legacy daily envelope transport with an original run", () => {
  const fixture = createCliFixture();
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, created_at)
    VALUES ('daily-run-1', 'daily', 0, 1, 1, 'ready', '2026-08-27T08:00:00+08:00')`).run();
  writeJson(join(fixture.data, "agent-briefing.json"), {
    pipeline: "daily", run_id: "daily-run-1", meta: { date: "2026-08-27" },
  });
  const capturePath = join(fixture.data, "lark-args.txt");
  const { fakeBin } = createFakeLarkCli(fixture.home, [
    'const { readFileSync, writeFileSync } = require("node:fs");',
    'writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ args: process.argv.slice(2), card: JSON.parse(readFileSync(0, "utf8")) }));',
    'console.log(JSON.stringify({ ok: true, data: { message_id: "om_legacy_pipeline" } }));',
  ].join("\n"));
  writeFileSync(join(fixture.home, "config.toml"), "[user]\nfeishu_open_id = \"ou_test\"\n");
  const innerCard = {
    schema: "2.0",
    header: { title: { tag: "plain_text", content: "内层卡片" } },
    body: { elements: [] },
  };
  writeJson(join(fixture.data, "agent-card.json"), {
    schema_version: 2,
    pipeline: "daily",
    source: "agent-analysis",
    run_id: "daily-run-1",
    counts: { total: 1, p0: 0, p1: 1, p2: 0 },
    card: innerCard,
  });
  const result = spawnSync(process.execPath, [
    "scripts/pipeline/send-feishu.js",
    "--card",
    join(fixture.data, "agent-card.json"),
  ], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ZYMAIL_HOME: fixture.home,
      PATH: `${fakeBin}${delimiter}${process.env.PATH || ""}`,
      CAPTURE_FILE: capturePath,
      NODE_ENV: "test",
      ZYMAIL_TEST_NOW: "2026-08-27T09:00:00+08:00",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const { args, card } = JSON.parse(readFileSync(capturePath, "utf8"));
  assert.ok(args.includes("--content"));
  assert.deepEqual(card, innerCard);
  cleanupFixture(fixture);
});
