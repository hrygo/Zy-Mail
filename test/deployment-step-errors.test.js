import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

import {
  cleanupFixture,
  createCliFixture,
  insertInbound,
} from "./helpers/cli-fixtures.js";

const projectRoot = resolve(import.meta.dirname, "..");
const UPSERT = resolve(projectRoot, "scripts/pipeline/upsert-action-items.js");
const SYNC_TASKS = resolve(projectRoot, "scripts/pipeline/sync-tasks.js");

function runScript(script, home, extraEnv = {}) {
  return spawnSync(process.execPath, [script], {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      ZYMAIL_HOME: home,
      ...extraEnv,
    },
    encoding: "utf8",
  });
}

test("malformed action-items input exits nonzero", () => {
  const fixture = createCliFixture();
  fixture.db.close();
  writeFileSync(join(fixture.data, "action-items.json"), "{not-json");

  try {
    const result = runScript(UPSERT, fixture.home);
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    cleanupFixture(fixture);
  }
});

test("failed Feishu task creation exits nonzero", () => {
  const fixture = createCliFixture();
  const emailId = insertInbound(fixture.db, {
    message_id: "task-failure-mail",
    subject: "Task failure",
  });
  fixture.db.prepare(`INSERT INTO action_items
    (email_id, description, deadline, priority, status)
    VALUES (?, ?, ?, ?, 'pending')`)
    .run(emailId, "提交任务失败测试", "2099-12-31", "high");
  fixture.db.close();

  const fakeBin = join(fixture.home, "bin");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "lark-cli"), [
    "#!/bin/sh",
    "if [ \"$1\" = \"auth\" ]; then printf '%s\\n' '{\"identities\":{\"user\":{\"openId\":\"ou_test\"}}}'; exit 0; fi",
    "if [ \"$1\" = \"task\" ] && [ \"$2\" = \"+get-my-tasks\" ]; then printf '%s\\n' '{\"ok\":true,\"data\":{\"items\":[]}}'; exit 0; fi",
    "if [ \"$1\" = \"task\" ] && [ \"$2\" = \"+create\" ]; then exit 1; fi",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(join(fakeBin, "lark-cli"), 0o755);
  writeFileSync(join(fixture.home, "config.toml"), [
    "[user]",
    'feishu_open_id = "ou_test"',
    "",
    "[feishu]",
    "task_creation_enabled = true",
    "",
  ].join("\n"));

  try {
    const result = runScript(SYNC_TASKS, fixture.home, {
      PATH: `${fakeBin}${delimiter}${process.env.PATH || ""}`,
    });
    assert.notEqual(result.status, 0);
  } finally {
    cleanupFixture(fixture);
  }
});

test("failed Feishu task read stops before creating new tasks", () => {
  const fixture = createCliFixture();
  const emailId = insertInbound(fixture.db, {
    message_id: "task-read-failure-mail",
    subject: "Task read failure",
  });
  fixture.db.prepare(`INSERT INTO action_items
    (email_id, description, deadline, priority, status)
    VALUES (?, ?, ?, ?, 'pending')`)
    .run(emailId, "读取失败时不创建重复任务", "2099-12-31", "high");
  fixture.db.close();

  const fakeBin = join(fixture.home, "bin");
  const marker = join(fixture.home, "task-created.marker");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "lark-cli"), [
    "#!/bin/sh",
    "if [ \"$1\" = \"auth\" ]; then printf '%s\\n' '{\"identities\":{\"user\":{\"openId\":\"ou_test\"}}}'; exit 0; fi",
    "if [ \"$1\" = \"task\" ] && [ \"$2\" = \"+get-my-tasks\" ]; then exit 1; fi",
    "if [ \"$1\" = \"task\" ] && [ \"$2\" = \"+create\" ]; then : > \"$TASK_CREATE_MARKER\"; exit 0; fi",
    "exit 0",
    "",
  ].join("\\n"));
  chmodSync(join(fakeBin, "lark-cli"), 0o755);
  writeFileSync(join(fixture.home, "config.toml"), [
    "[user]",
    'feishu_open_id = "ou_test"',
    "",
    "[feishu]",
    "task_creation_enabled = true",
    "",
  ].join("\n"));

  try {
    const result = runScript(SYNC_TASKS, fixture.home, {
      PATH: `${fakeBin}${delimiter}${process.env.PATH || ""}`,
      TASK_CREATE_MARKER: marker,
    });
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(existsSync(marker), false);
  } finally {
    cleanupFixture(fixture);
  }
});
