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
import { insertKnowledgeEntry } from "./helpers/knowledge-v2-fixtures.js";
import { newPublicId } from "../src/workspace/ids.js";
import { commandReferencesMatch, generateCommandReference } from "../scripts/generate-command-reference.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");
const NOW = "2026-09-05T00:00:00.000Z";
const SITUATION_ID = "sit_abcdefghijklmnopqrstuvwxyz";
const KNOWLEDGE_ID = "kn_abcdefghijklmnopqrstuvwxyz";
const KNOWLEDGE_REVISION_ID = "kr_abcdefghijklmnopqrstuvwxyz";

function createHome() {
  return mkdtempSync(join(tmpdir(), "zymail-topic-cli-"));
}

function writeRequest(home, value, name = "request.json") {
  const path = join(home, name);
  writeFileSync(path, JSON.stringify(value), "utf8");
  return path;
}

function run(home, args, { agentJson = true, env = {} } = {}) {
  const invocation = [CLI, "topic", ...args];
  if (agentJson) invocation.push("--agent-json");
  return spawnSync(process.execPath, invocation, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1", ...env },
  });
}

function runWithEnvAgentJson(home, args) {
  return run(home, args, { agentJson: false, env: { ZYMAIL_AGENT_JSON: "1" } });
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

function assertLocalEffects(payload, { write = true } = {}) {
  assert.equal(payload.side_effects.local_read, true);
  assert.equal(payload.side_effects.local_write, write);
  assertNoRemoteEffects(payload);
}

function cleanup(home) {
  rmSync(home, { recursive: true, force: true });
}

function seedTargets(home) {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const db = createDatabase(join(dataDir, "mail.db"));
  initSchema(db);
  db.prepare(`INSERT INTO emails (message_id, subject, thread_id, direction)
    VALUES ('topic-cli-message', '上下文邮件', 'topic-cli-thread', 'inbound')`).run();
  db.prepare(`INSERT INTO situations
    (situation_id, version, title, description, priority, status, created_at, updated_at)
    VALUES (?, 1, '关联事项', '事项摘要', 'P1', 'active', ?, ?)`)
    .run(SITUATION_ID, NOW, NOW);
  db.prepare(`INSERT INTO situation_emails (situation_id, email_id, created_at)
    VALUES (?, (SELECT id FROM emails WHERE message_id = 'topic-cli-message'), ?)`)
    .run(SITUATION_ID, NOW);
  db.prepare(`INSERT INTO situation_threads (situation_id, thread_id, created_at)
    VALUES (?, 'topic-cli-thread', ?)`)
    .run(SITUATION_ID, NOW);
  insertKnowledgeEntry(db, {
    entry_id: KNOWLEDGE_ID,
    revision_id: KNOWLEDGE_REVISION_ID,
    title: "知识摘要",
    claim: "私密正文",
    texts: ["私密正文"],
    created_at: NOW,
    updated_at: NOW,
  });
  db.close();
}

function createInput(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "external_agent",
    kind: "project",
    title: "预算项目",
    summary: "等待预算确认",
    ...overrides,
  };
}

function mutationInput(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "external_agent",
    expected_version: 1,
    ...overrides,
  };
}

test("topic create, revise, link, unlink, show, list, and timeline share one local state", () => {
  const home = createHome();
  seedTargets(home);
  const createPath = writeRequest(home, createInput());
  try {
    const createdResult = run(home, ["create", "--input", createPath]);
    const created = parseResult(createdResult);
    assert.equal(createdResult.status, 0, createdResult.stderr);
    assert.equal(created.command, "topic");
    assert.equal(created.code, "TOPIC_CREATED");
    assert.equal(created.data.context.version, 1);
    assert.match(created.data.context.context_id, /^ctx_[a-z2-7]{26}$/);
    assert.equal(created.data.event.event_type, "created");
    assertLocalEffects(created);
    const contextId = created.data.context.context_id;

    const revisedInput = writeRequest(home, mutationInput({
      expected_version: 1,
      title: "预算项目（二次确认）",
      reason: "补充范围",
    }), "revise.json");
    const revisedResult = run(home, ["revise", contextId, "--input", revisedInput]);
    const revised = parseResult(revisedResult);
    assert.equal(revisedResult.status, 0, revisedResult.stderr);
    assert.equal(revised.code, "TOPIC_REVISED");
    assert.equal(revised.data.context.version, 2);
    assert.equal(revised.data.context.title, "预算项目（二次确认）");
    assertLocalEffects(revised);

    const situationLinkInput = writeRequest(home, mutationInput({
      expected_version: 2,
      target: { type: "situation", id: SITUATION_ID },
    }), "situation-link.json");
    const situationLink = parseResult(run(home, ["link", contextId, "--input", situationLinkInput]));
    assert.equal(situationLink.code, "TOPIC_LINKED");
    assert.equal(situationLink.data.context.version, 3);
    assertLocalEffects(situationLink);

    const knowledgeLinkInput = writeRequest(home, mutationInput({
      expected_version: 3,
      target: { type: "knowledge", id: KNOWLEDGE_ID },
    }), "knowledge-link.json");
    const knowledgeLink = parseResult(run(home, ["link", contextId, "--input", knowledgeLinkInput]));
    assert.equal(knowledgeLink.data.context.version, 4);
    assert.equal(knowledgeLink.data.event.event_type, "knowledge_linked");
    assertLocalEffects(knowledgeLink);

    const shown = parseResult(run(home, ["show", contextId]));
    assert.equal(shown.code, "TOPIC_SHOW_READY");
    assert.deepEqual(shown.data.context, knowledgeLink.data.context);
    assert.deepEqual(shown.data.linked_situations.map(({ situation_id }) => situation_id), [SITUATION_ID]);
    assert.deepEqual(shown.data.linked_knowledge.map(({ entry_id }) => entry_id), [KNOWLEDGE_ID]);
    assert.deepEqual(shown.data.derived_mail_thread_evidence, {
      email_ids: [1],
      thread_ids: ["topic-cli-thread"],
      email_count: 1,
      thread_count: 1,
    });
    assert.deepEqual(shown.data.timeline.map(({ event_type }) => event_type), ["created", "updated", "situation_linked", "knowledge_linked"]);
    assert.doesNotMatch(JSON.stringify(shown), /私密正文/);
    assertLocalEffects(shown, { write: false });

    const timeline = parseResult(run(home, ["timeline", contextId, "--limit", "2"]));
    assert.equal(timeline.code, "TOPIC_TIMELINE_READY");
    assert.equal(timeline.data.events.length, 2);
    assert.equal(timeline.data.events[0].event_type, "created");
    assert.match(timeline.data.events[0].event_id, /^ce_[a-z2-7]{26}$/);
    assertLocalEffects(timeline, { write: false });

    const after = timeline.data.events.at(-1).event_id;
    const remainder = parseResult(run(home, ["timeline", contextId, "--after", after]));
    assert.deepEqual(remainder.data.events.map(({ event_type }) => event_type), ["situation_linked", "knowledge_linked"]);

    const unlinkInput = writeRequest(home, mutationInput({
      expected_version: 4,
      target: { type: "situation", id: SITUATION_ID },
    }), "situation-unlink.json");
    const unlinked = parseResult(run(home, ["unlink", contextId, "--input", unlinkInput]));
    assert.equal(unlinked.code, "TOPIC_UNLINKED");
    assert.equal(unlinked.data.context.version, 5);
    assert.equal(unlinked.data.event.event_type, "situation_unlinked");
    assertLocalEffects(unlinked);
  } finally {
    cleanup(home);
  }
});

test("topic list supports bounded filters and cursor readback", () => {
  const home = createHome();
  const firstInput = writeRequest(home, createInput({ title: "A 项目", kind: "project" }), "first.json");
  const secondInput = writeRequest(home, createInput({ title: "B 主题", kind: "topic" }), "second.json");
  try {
    const first = parseResult(run(home, ["create", "--input", firstInput]));
    const second = parseResult(run(home, ["create", "--input", secondInput]));
    const firstPage = parseResult(run(home, ["list", "--kind", "project", "--limit", "1"]));
    assert.equal(firstPage.code, "TOPIC_LIST_READY");
    assert.equal(firstPage.data.contexts.length, 1);
    assert.equal(firstPage.data.contexts[0].kind, "project");
    assertLocalEffects(firstPage, { write: false });

    const queryPage = parseResult(run(home, ["list", "--query", "B 主题"]));
    assert.deepEqual(queryPage.data.contexts.map(({ context_id }) => context_id), [second.data.context.context_id]);
    const afterPage = parseResult(run(home, ["list", "--after", first.data.context.context_id]));
    assert.deepEqual(afterPage.data.contexts.map(({ context_id }) => context_id), [second.data.context.context_id].filter((id) => id > first.data.context.context_id));
  } finally {
    cleanup(home);
  }
});

test("topic revise forwards partial fields while preserving the other context fields", () => {
  const home = createHome();
  const createPath = writeRequest(home, createInput());
  try {
    const created = parseResult(run(home, ["create", "--input", createPath]));
    const contextId = created.data.context.context_id;
    const revisePath = writeRequest(home, mutationInput({
      expected_version: 1,
      summary: "仅更新摘要",
    }), "partial-revise.json");
    const revised = parseResult(run(home, ["revise", contextId, "--input", revisePath]));
    assert.equal(revised.status, "ready");
    assert.equal(revised.data.context.version, 2);
    assert.equal(revised.data.context.title, "预算项目");
    assert.equal(revised.data.context.summary, "仅更新摘要");
    assertLocalEffects(revised);
  } finally {
    cleanup(home);
  }
});

test("topic emits agent JSON from the environment and has no remote effects", () => {
  const home = createHome();
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(join(home, "data", "mail.db"));
    initSchema(db);
    db.close();
    const result = runWithEnvAgentJson(home, ["list"]);
    const payload = parseResult(result);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.command, "topic");
    assert.equal(payload.status, "ready");
    assertLocalEffects(payload, { write: false });
  } finally {
    cleanup(home);
  }
});

test("topic rejects unsafe input files before opening SQLite", { skip: process.platform === "win32" }, () => {
  const home = createHome();
  const malformed = join(home, "malformed.json");
  const oversized = join(home, "oversized.json");
  const invalidUtf8 = join(home, "invalid-utf8.json");
  const target = join(home, "target.json");
  const symlink = join(home, "symlink.json");
  try {
    writeFileSync(malformed, "{not json", "utf8");
    writeFileSync(oversized, "x".repeat(1024 * 1024 + 1), "utf8");
    writeFileSync(invalidUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
    writeFileSync(target, JSON.stringify(createInput()), "utf8");
    symlinkSync(target, symlink);
    for (const input of [malformed, oversized, invalidUtf8, symlink]) {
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

test("topic rejects unknown arguments, IDs, limits, and input fields before opening SQLite", () => {
  const home = createHome();
  const validInput = writeRequest(home, createInput(), "valid.json");
  const unknownInput = writeRequest(home, { ...createInput(), unknown: true }, "unknown.json");
  try {
    const invalidInvocations = [
      ["list", "--unknown"],
      ["list", "--limit", "0"],
      ["list", "--limit", "201"],
      ["list", "--limit", "1", "--limit", "2"],
      ["list", "extra"],
      ["show", "not-a-context-id"],
      ["timeline", "ctx_abcdefghijklmnopqrstuvwxyz", "--after", "not-an-event"],
      ["create"],
      ["create", "--input", validInput, "--input", validInput],
      ["revise", "not-a-context-id", "--input", validInput],
    ];
    for (const invocation of invalidInvocations) {
      const result = run(home, invocation);
      const payload = parseResult(result);
      assert.notEqual(result.status, 0);
      assert.equal(payload.status, "failed");
      assert.equal(payload.side_effects.local_read, false);
      assert.equal(payload.side_effects.local_write, false);
      assertNoRemoteEffects(payload);
    }
    const unknown = parseResult(run(home, ["create", "--input", unknownInput]));
    assert.equal(unknown.status, "failed");
    assert.equal(unknown.code, "TOPIC_INPUT_INVALID");
    assert.equal(unknown.side_effects.local_read, true);
    assert.equal(unknown.side_effects.local_write, false);
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    cleanup(home);
  }
});

test("topic catalog and generated command reference expose local project/topic operations", () => {
  const topic = getCommand("topic");
  assert.ok(topic);
  assert.equal(topic.script, "topics.js");
  assert.equal(topic.group, "data");
  assert.deepEqual(topic.sideEffectClass, ["READ_LOCAL", "WRITE_LOCAL"]);
  assert.equal(topic.supportsAgentJson, true);
  assert.equal(topic.inputSchema, "command-input-v1");
  assert.equal(topic.resultSchema, "command-result-v1");
  assert.deepEqual(topic.subcommands.map(({ name }) => name), [
    "list [--kind project|topic] [--status active|archived] [--query <text>] [--limit <1..200>] [--after <ctx_id>]",
    "show <ctx_id>",
    "timeline <ctx_id> [--limit <1..200>] [--after <ce_id>]",
    "create --input <request.json>",
    "revise <ctx_id> --input <request.json>",
    "link <ctx_id> --input <request.json>",
    "unlink <ctx_id> --input <request.json>",
  ]);
  assert.equal(COMMAND_CATALOG.filter(({ name }) => name === "context").length, 1);
  assert.equal(COMMAND_CATALOG.filter(({ name }) => name === "topic").length, 1);
  const reference = readFileSync(resolve(ROOT, "skill/references/command-reference.md"), "utf8");
  assert.equal(commandReferencesMatch(reference, generateCommandReference(COMMAND_CATALOG)), true);
  assert.match(reference, /## zy-mail topic/);
  assert.match(reference, /READ_LOCAL, WRITE_LOCAL/);
  assert.match(reference, /supports --agent-json: yes/);
});
