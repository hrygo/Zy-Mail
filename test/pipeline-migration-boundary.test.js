import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

test("migration modules stay local and do not initialize remote sessions", () => {
  for (const file of [
    "src/db/migrations/runner.js",
    "src/db/migrations/backup.js",
    "src/db/migrations/definitions.js",
    "src/db/migrations/legacy-artifacts.js",
  ]) {
    const source = readFileSync(resolve(root, file), "utf8");
    assert.doesNotMatch(source, /ApiSession|fetch-unread|fetch-sent|refreshSession|sendFeishu/);
  }
});

test("local pipeline entry points keep remote work behind explicit fetch", () => {
  const runAll = readFileSync(resolve(root, "scripts/pipeline/run-all.js"), "utf8");
  const patrol = readFileSync(resolve(root, "scripts/pipeline/mail-patrol.js"), "utf8");
  assert.match(runAll, /if \(doFetch\)/);
  assert.doesNotMatch(patrol, /fetch-unread|fetch-sent|new ApiSession\(/);
});

test("attachment extraction uses the centralized download root by default", () => {
  const extract = readFileSync(resolve(root, "scripts/pipeline/extract-attachments.js"), "utf8");
  assert.doesNotMatch(extract, /resolve\(process\.cwd\(\),\s*[\"']downloads/);
  assert.match(extract, /getArgValue\(process\.argv,\s*[\"']--output-dir[\"']\)\s*\|\|\s*paths\.downloads/);
});

test("historical attachment extraction uses only persisted levels", () => {
  const extract = readFileSync(resolve(root, "scripts/pipeline/extract-attachments.js"), "utf8");

  assert.doesNotMatch(extract, /\bclassifyEmail\b/);
  assert.match(extract, /function persistedLevel\(email\)/);
  assert.match(extract, /return VALID_LEVELS\.has\(email\?\.level\) \? email\.level : "P2";/);
  assert.equal((extract.match(/const level = persistedLevel\(email\);/g) || []).length, 2);
  assert.match(extract, /const p0p1Count = emails\.filter\(e => persistedLevel\(e\) !== "P2"\)\.length;/);
  assert.match(extract, /const isDeepAnalysis = level !== "P2" \|\| INIT_MODE;/);
});

test("fetch unread artifacts preserve the computed priority level", async () => {
  const { buildUnreadFetchRecord } = await import("../scripts/pipeline/fetch-unread-record.js");
  const result = buildUnreadFetchRecord({
    mid: "api-1",
    messageId: "<fetch-level@test>",
    subject: "Priority mail",
    from: "Sender <sender@test>",
    to: ["recipient@test"],
    cc: [],
    date: "2026-08-31T09:00:00+08:00",
    textBody: "Body",
    htmlBody: "<p>Body</p>",
    attachments: [],
    inReplyTo: null,
    references: [],
    threadId: null,
  }, {
    batchId: "fetch-test",
    priorityRules: [{
      id: "priority-rule",
      enabled: true,
      type: "sender",
      pattern: "sender@test",
      match: "exact",
      level: "P1",
      source: "user",
    }],
  });

  assert.equal(result.level, "P1");
  assert.equal(result.email.level, "P1");
});

test("attachment extraction does not reclassify missing historical levels", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-attachment-level-boundary-"));
  const data = join(home, "data");
  const inbox = join(data, "inbox", "batch-history");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(home, "config.toml"), [
    "[watched]",
    "keywords = [\"new-rule-hit\"]",
    "senders = []",
    "",
  ].join("\n"));
  writeFileSync(join(data, "unread-history.json"), JSON.stringify([
    { message_id: "missing", subject: "new-rule-hit", from: "new-rule-sender@example.test" },
    { message_id: "persisted", level: "P1", subject: "ordinary" },
    { message_id: "invalid", level: "P9", subject: "new-rule-hit", from: "new-rule-sender@example.test" },
  ]));

  try {
    const result = spawnSync(
      process.execPath,
      ["scripts/pipeline/extract-attachments.js"],
      {
        cwd: root,
        env: { ...process.env, ZYMAIL_HOME: home },
        encoding: "utf8",
      },
    );

    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(readFileSync(join(data, "attachment-analysis.json"), "utf8"));
    assert.deepEqual(output.map((email) => email.level), ["P2", "P1", "P2"]);
    assert.match(result.stdout, /1 P0\/P1 \(deep\), 2 P2 \(path only\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
