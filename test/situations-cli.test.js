import { withoutSqliteExperimentalWarning } from "../scripts/test-diagnostics.js";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { COMMAND_CATALOG, getCommand } from "../src/cli/command-catalog.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { newPublicId } from "../src/workspace/ids.js";
import { commandReferencesMatch, generateCommandReference } from "../scripts/generate-command-reference.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

function createHome({ seedEmails = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "zymail-situation-cli-"));
  if (!seedEmails) return home;

  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const db = createDatabase(join(dataDir, "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails (subject, thread_id) VALUES (?, ?)").run("预算方案", "thread-budget");
  db.prepare("INSERT INTO emails (subject, thread_id) VALUES (?, ?)").run("补充材料", "thread-followup");
  db.close();
  return home;
}

function writeRequest(home, value, name = "request.json") {
  const path = join(home, name);
  writeFileSync(path, JSON.stringify(value), "utf8");
  return path;
}

function run(home, args, { agentJson = true } = {}) {
  const invocation = [CLI, "situation", ...args];
  if (agentJson) invocation.push("--agent-json");
  return spawnSync(process.execPath, invocation, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
  });
}

function runWithEnvAgentJson(home, args) {
  return spawnSync(process.execPath, [CLI, "situation", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, ZYMAIL_AGENT_JSON: "1", NO_COLOR: "1" },
  });
}

function parseResult(result) {
  assert.equal(withoutSqliteExperimentalWarning(result.stderr), "", `unexpected stderr: ${result.stderr}`);
  assert.ok(result.stdout.trim(), "CLI must emit one JSON result");
  return JSON.parse(result.stdout);
}

function assertNoRemoteEffects(payload) {
  assert.equal(payload.side_effects.remote_read, false);
  assert.equal(payload.side_effects.remote_write, false);
  assert.equal(payload.side_effects.external_notification, false);
  assert.equal(payload.side_effects.destructive_remote, false);
}

function cleanup(home) {
  rmSync(home, { recursive: true, force: true });
}

test("situation create, show, list, update, and attach commands preserve one local state", () => {
  const home = createHome({ seedEmails: true });
  const createInput = writeRequest(home, {
    request_id: newPublicId("req"),
    actor: "external_agent",
    title: "确认预算方案",
    description: "等待财务确认后回复邮件。",
    priority: "P0",
    email_ids: [1],
    thread_ids: ["thread-budget"],
  });
  try {
    const createdResult = run(home, ["create", "--input", createInput]);
    const created = parseResult(createdResult);
    assert.equal(createdResult.status, 0, createdResult.stderr);
    assert.equal(created.command, "situation");
    assert.equal(created.status, "ready");
    assert.equal(created.data.situation.version, 1);
    assert.deepEqual(created.data.links, { email_ids: [1], thread_ids: ["thread-budget"] });
    assert.equal(created.side_effects.local_read, true);
    assert.equal(created.side_effects.local_write, true);
    assertNoRemoteEffects(created);

    const situationId = created.data.situation.situation_id;
    const shownResult = run(home, ["show", situationId]);
    const shown = parseResult(shownResult);
    assert.equal(shownResult.status, 0, shownResult.stderr);
    assert.deepEqual(shown.data.situation, created.data.situation);
    assert.deepEqual(shown.data.links, created.data.links);
    assert.deepEqual(shown.data.history, [created.data.initial_history]);
    assert.equal(shown.side_effects.local_read, true);
    assert.equal(shown.side_effects.local_write, false);
    assertNoRemoteEffects(shown);

    const listedResult = run(home, ["list", "--status", "active", "--priority", "P0"]);
    const listed = parseResult(listedResult);
    assert.equal(listedResult.status, 0, listedResult.stderr);
    assert.deepEqual(listed.data.situations.map(({ situation_id }) => situation_id), [situationId]);
    assert.equal(listed.side_effects.local_read, true);
    assert.equal(listed.side_effects.local_write, false);
    assertNoRemoteEffects(listed);

    const updateInput = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "external_agent",
      expected_version: 1,
      status: "waiting",
      waiting_on: "财务负责人",
      reason: "等待预算确认",
    }, "update.json");
    const updatedResult = run(home, ["update", situationId, "--input", updateInput]);
    const updated = parseResult(updatedResult);
    assert.equal(updatedResult.status, 0, updatedResult.stderr);
    assert.equal(updated.data.situation.version, 2);
    assert.equal(updated.data.situation.status, "waiting");
    assert.equal(updated.data.history.next_status, "waiting");
    assertNoRemoteEffects(updated);

    const attachEmailInput = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "external_agent",
      expected_version: 2,
      email_id: 2,
    }, "attach-email.json");
    const attachedEmailResult = run(home, ["attach-email", situationId, "--input", attachEmailInput]);
    const attachedEmail = parseResult(attachedEmailResult);
    assert.equal(attachedEmailResult.status, 0, attachedEmailResult.stderr);
    assert.equal(attachedEmail.data.situation.version, 3);
    assert.deepEqual(attachedEmail.data.links.email_ids, [1, 2]);
    assertNoRemoteEffects(attachedEmail);

    const attachThreadInput = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "external_agent",
      expected_version: 3,
      thread_id: "thread-followup",
    }, "attach-thread.json");
    const attachedThreadResult = run(home, ["attach-thread", situationId, "--input", attachThreadInput]);
    const attachedThread = parseResult(attachedThreadResult);
    assert.equal(attachedThreadResult.status, 0, attachedThreadResult.stderr);
    assert.equal(attachedThread.data.situation.version, 4);
    assert.deepEqual(attachedThread.data.links.thread_ids, ["thread-budget", "thread-followup"]);
    assertNoRemoteEffects(attachedThread);

    const finalResult = run(home, ["show", situationId]);
    const final = parseResult(finalResult);
    assert.equal(finalResult.status, 0, finalResult.stderr);
    assert.equal(final.data.situation.version, 4);
    assert.equal(final.data.situation.status, "waiting");
    assert.deepEqual(final.data.links, { email_ids: [1, 2], thread_ids: ["thread-budget", "thread-followup"] });
    assert.equal(final.data.history.length, 2);
    assertNoRemoteEffects(final);
  } finally {
    cleanup(home);
  }
});

test("situation create replays identical request IDs and rejects stale versions", () => {
  const home = createHome();
  const request = {
    request_id: newPublicId("req"),
    actor: "external_agent",
    title: "幂等事项",
    description: "只创建一次",
  };
  const input = writeRequest(home, request);
  try {
    const firstResult = run(home, ["create", "--input", input]);
    const first = parseResult(firstResult);
    assert.equal(firstResult.status, 0, firstResult.stderr);

    const replayResult = run(home, ["create", "--input", input]);
    const replay = parseResult(replayResult);
    assert.equal(replayResult.status, 0, replayResult.stderr);
    assert.deepEqual(replay.data, first.data);
    assert.equal(replay.data.situation.situation_id, first.data.situation.situation_id);
    assertNoRemoteEffects(replay);

    const situationId = first.data.situation.situation_id;
    const staleInput = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "external_agent",
      expected_version: 1,
      title: "过期更新",
    }, "stale.json");
    const updateInput = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "external_agent",
      expected_version: 1,
      title: "第一次更新",
    }, "update.json");
    const updateResult = run(home, ["update", situationId, "--input", updateInput]);
    assert.equal(updateResult.status, 0, updateResult.stderr);

    const staleResult = run(home, ["update", situationId, "--input", staleInput]);
    const stale = parseResult(staleResult);
    assert.notEqual(staleResult.status, 0);
    assert.equal(stale.code, "VERSION_CONFLICT");
    assert.equal(stale.side_effects.local_read, true);
    assert.equal(stale.side_effects.local_write, true);
    assertNoRemoteEffects(stale);

    const shown = parseResult(run(home, ["show", situationId]));
    assert.equal(shown.data.situation.version, 2);
    assert.equal(shown.data.situation.title, "第一次更新");
  } finally {
    cleanup(home);
  }
});

test("situation accepts ZYMAIL_AGENT_JSON without the flag and reports no remote effects", () => {
  const home = createHome();
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(join(home, "data", "mail.db"));
    initSchema(db);
    db.close();
    const result = runWithEnvAgentJson(home, ["list"]);
    const payload = parseResult(result);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.command, "situation");
    assert.equal(payload.status, "ready");
    assert.equal(payload.side_effects.local_read, true);
    assert.equal(payload.side_effects.local_write, false);
    assertNoRemoteEffects(payload);
  } finally {
    cleanup(home);
  }
});

test("situation rejects malformed, oversized, and symlinked input files", { skip: process.platform === "win32" }, () => {
  const home = createHome();
  const malformed = join(home, "malformed.json");
  const oversized = join(home, "oversized.json");
  const target = join(home, "target.json");
  const symlink = join(home, "symlink.json");
  try {
    writeFileSync(malformed, "{not json", "utf8");
    writeFileSync(oversized, "x".repeat(1024 * 1024 + 1), "utf8");
    writeFileSync(target, JSON.stringify({ request_id: newPublicId("req"), actor: "external_agent", title: "target" }), "utf8");
    symlinkSync(target, symlink);

    for (const input of [malformed, oversized, symlink]) {
      const result = run(home, ["create", "--input", input]);
      const payload = parseResult(result);
      assert.notEqual(result.status, 0);
      assert.equal(payload.status, "failed");
      assert.equal(payload.side_effects.local_read, true);
      assert.equal(payload.side_effects.local_write, false);
      assertNoRemoteEffects(payload);
      assert.equal(payload.message.includes(input), false);
    }
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    cleanup(home);
  }
});

test("situation rejects unknown, duplicate, missing, and invalid arguments before opening SQLite", () => {
  const home = createHome();
  try {
    const invalidInvocations = [
      ["list", "--unknown"],
      ["list", "--status", "active", "--status", "waiting"],
      ["show", "not-a-situation"],
      ["create"],
      ["create", "--input", join(home, "missing.json"), "--input", join(home, "other.json")],
      ["update", "not-a-situation", "--input", join(home, "missing.json")],
    ];
    for (const args of invalidInvocations) {
      const result = run(home, args);
      const payload = parseResult(result);
      assert.notEqual(result.status, 0);
      assert.equal(payload.status, "failed");
      assert.equal(payload.side_effects.local_read, false);
      assert.equal(payload.side_effects.local_write, false);
      assertNoRemoteEffects(payload);
    }
    const textMode = run(home, ["create"], { agentJson: false });
    const textModePayload = parseResult(textMode);
    assert.notEqual(textMode.status, 0);
    assert.equal(textModePayload.command, "situation");
    assert.equal(textModePayload.code, "SITUATION_INPUT_REQUIRED");
    assert.equal(textModePayload.side_effects.local_read, false);
    assert.equal(textModePayload.side_effects.local_write, false);
    assert.equal(existsSync(join(home, "data")), false);
  } finally {
    cleanup(home);
  }
});

test("situation attach-action and detach-action manage action item links idempotently", () => {
  const home = createHome({ seedEmails: true });
  const db = createDatabase(join(home, "data", "mail.db"));
  db.prepare("INSERT INTO action_items (id, email_id, description, status, version) VALUES (1, 1, '测试待办动作', 'pending', 0)").run();
  db.close();

  const createInput = writeRequest(home, {
    request_id: newPublicId("req"),
    actor: "external_agent",
    title: "待办事项",
    description: "关联待办动作测试",
    priority: "P1",
  });
  const created = parseResult(run(home, ["create", "--input", createInput]));
  const situationId = created.data.situation.situation_id;

  // 1. 成功关联
  const attachReqId = newPublicId("req");
  const attachInput = writeRequest(home, {
    request_id: attachReqId,
    actor: "external_agent",
    situation_id: situationId,
    action_item_id: 1,
    expected_version: 0,
  }, "attach-action.json");
  const attachedResult = run(home, ["attach-action", "--input", attachInput]);
  const attached = parseResult(attachedResult);
  assert.equal(attachedResult.status, 0);
  assert.equal(attached.status, "ready");
  assert.equal(attached.data.action_item.situation_id, situationId);
  assert.equal(attached.data.action_item.version, 1);
  assertNoRemoteEffects(attached);

  // 2. 幂等重放
  const replayResult = run(home, ["attach-action", "--input", attachInput]);
  const replay = parseResult(replayResult);
  assert.equal(replayResult.status, 0);
  assert.deepEqual(replay.data, attached.data);
  assertNoRemoteEffects(replay);

  // 3. 同一 request_id 不同参数报冲突
  const conflictInput = writeRequest(home, {
    request_id: attachReqId,
    actor: "external_agent",
    situation_id: situationId,
    action_item_id: 1,
    expected_version: 1,
  }, "conflict.json");
  const conflictResult = run(home, ["attach-action", "--input", conflictInput]);
  const conflict = parseResult(conflictResult);
  assert.notEqual(conflictResult.status, 0);
  assert.equal(conflict.code, "IDEMPOTENCY_CONFLICT");

  // 4. 版本冲突
  const staleReqId = newPublicId("req");
  const staleInput = writeRequest(home, {
    request_id: staleReqId,
    actor: "external_agent",
    situation_id: situationId,
    action_item_id: 1,
    expected_version: 0,
  }, "stale-action.json");
  const staleResult = run(home, ["attach-action", "--input", staleInput]);
  const stale = parseResult(staleResult);
  assert.notEqual(staleResult.status, 0);
  assert.equal(stale.code, "VERSION_CONFLICT");

  // 5. 不存在对象
  const notFoundReqId = newPublicId("req");
  const notFoundInput = writeRequest(home, {
    request_id: notFoundReqId,
    actor: "external_agent",
    situation_id: situationId,
    action_item_id: 9999,
    expected_version: 0,
  }, "not-found.json");
  const notFoundResult = run(home, ["attach-action", "--input", notFoundInput]);
  const notFound = parseResult(notFoundResult);
  assert.notEqual(notFoundResult.status, 0);
  assert.equal(notFound.code, "NOT_FOUND");

  // 6. 成功解除关联
  const detachReqId = newPublicId("req");
  const detachInput = writeRequest(home, {
    request_id: detachReqId,
    actor: "external_agent",
    situation_id: situationId,
    action_item_id: 1,
    expected_version: 1,
  }, "detach-action.json");
  const detachedResult = run(home, ["detach-action", "--input", detachInput]);
  const detached = parseResult(detachedResult);
  assert.equal(detachedResult.status, 0);
  assert.equal(detached.status, "ready");
  assert.equal(detached.data.action_item.situation_id, null);
  assert.equal(detached.data.action_item.version, 2);
  assertNoRemoteEffects(detached);

  // 7. 解除未关联到该事项的待办
  const detachAgainReqId = newPublicId("req");
  const detachAgainInput = writeRequest(home, {
    request_id: detachAgainReqId,
    actor: "external_agent",
    situation_id: situationId,
    action_item_id: 1,
    expected_version: 2,
  }, "detach-again.json");
  const detachAgainResult = run(home, ["detach-action", "--input", detachAgainInput]);
  const detachAgain = parseResult(detachAgainResult);
  assert.notEqual(detachAgainResult.status, 0);
  assert.equal(detachAgain.code, "SITUATION_ACTION_NOT_ATTACHED");

  cleanup(home);
});

test("situation catalog and generated reference expose business subcommands and schemas", () => {
  const situation = getCommand("situation");
  assert.ok(situation);
  assert.equal(situation.group, "data");
  assert.equal(situation.inputSchema, "command-input-v1");
  assert.equal(situation.resultSchema, "command-result-v1");
  assert.equal(situation.supportsAgentJson, true);
  assert.deepEqual(situation.subcommands.map(({ name }) => name), [
    "list [--status <status>] [--priority <P0|P1|P2>] [--after <sit_id>]",
    "show <sit_id>",
    "create --input <request.json>",
    "update <sit_id> --input <request.json>",
    "attach-email <sit_id> --input <request.json>",
    "attach-thread <sit_id> --input <request.json>",
    "attach-action --input <request.json>",
    "detach-action --input <request.json>",
  ]);
  assert.equal(COMMAND_CATALOG.filter(({ name }) => name === "situation").length, 1);
  const reference = readFileSync(resolve(ROOT, "skill/references/command-reference.md"), "utf8");
  assert.equal(commandReferencesMatch(reference, generateCommandReference(COMMAND_CATALOG)), true);
  assert.match(reference, /## zy-mail situation/);
  assert.match(reference, /command-input-v1/);
  assert.match(reference, /supports --agent-json: yes/);
});
