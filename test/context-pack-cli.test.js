import { withoutSqliteExperimentalWarning } from "../scripts/test-diagnostics.js";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { insertKnowledgeEntry } from "./helpers/knowledge-v2-fixtures.js";
import { COMMAND_CATALOG, getCommand } from "../src/cli/command-catalog.js";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = resolve(ROOT, "bin/zy-mail.js");
const SCRIPT = resolve(ROOT, "scripts/pipeline/context-pack.js");
const THREAD_ID = "thread-context-pack-cli";
const SITUATION_ID = `sit_${"s".repeat(26)}`;
const KNOWLEDGE_ID = `kn_${"k".repeat(26)}`;
const REVISION_ID = `kr_${"r".repeat(26)}`;
const CONTEXT_ID = `ctx_${"c".repeat(26)}`;

function seedDatabase(db) {
  db.prepare(`
    INSERT INTO emails
      (message_id, api_mid, subject, from_addr, from_name, to_addr, cc_addr,
       date, text_body, html_body, to_list, cc_list, thread_id, direction)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "<context-pack-cli-1@example.test>",
    "context-pack-cli-1",
    "Context pack first mail",
    "sender@example.test",
    "Sender",
    "me@example.test",
    "",
    "2026-09-05T09:00:00+08:00",
    "first mail body",
    null,
    JSON.stringify(["me@example.test"]),
    JSON.stringify([]),
    THREAD_ID,
    "inbound",
  );
  db.prepare(`
    INSERT INTO emails
      (message_id, api_mid, subject, from_addr, from_name, to_addr, cc_addr,
       date, text_body, html_body, to_list, cc_list, thread_id, direction)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "<context-pack-cli-2@example.test>",
    "context-pack-cli-2",
    "Context pack second mail",
    "sender@example.test",
    "Sender",
    "me@example.test",
    "",
    "2026-09-05T10:00:00+08:00",
    "second mail body",
    null,
    JSON.stringify(["me@example.test"]),
    JSON.stringify([]),
    THREAD_ID,
    "inbound",
  );
  const now = "2026-09-05T11:00:00.000Z";
  db.prepare(`
    INSERT INTO situations
      (situation_id, version, title, description, priority, status,
       deadline_at, next_follow_up_at, waiting_on, created_at, updated_at)
    VALUES (?, 1, ?, ?, 'P1', 'active', NULL, NULL, NULL, ?, ?)
  `).run(SITUATION_ID, "Context pack situation", "A local situation", now, now);
  db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES (?, ?, ?)")
    .run(SITUATION_ID, 1, now);
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)")
    .run(SITUATION_ID, THREAD_ID, now);

  // Epoch 2 carries the body as one document and requires the scope on the
  // entry; the old context/implications/paragraphs columns are gone.
  insertKnowledgeEntry(db, {
    entry_id: KNOWLEDGE_ID,
    revision_id: REVISION_ID,
    title: "Context pack knowledge",
    claim: "A bounded local claim",
    texts: ["Knowledge body", "Knowledge observation"],
    created_at: now,
    updated_at: now,
  });
  db.prepare(`
    INSERT INTO office_contexts
      (context_id, version, kind, title, summary, status, created_at, updated_at)
    VALUES (?, 2, 'project', ?, ?, 'active', ?, ?)
  `).run(CONTEXT_ID, "Context pack project", "A bounded project summary", now, now);
  db.prepare("INSERT INTO context_situations (context_id, situation_id, created_at) VALUES (?, ?, ?)")
    .run(CONTEXT_ID, SITUATION_ID, now);
  db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?, ?, ?)")
    .run(CONTEXT_ID, KNOWLEDGE_ID, now);
  db.prepare(`
    INSERT INTO context_events
      (event_id, context_id, version, event_type, actor, reason, created_at)
    VALUES (?, ?, 1, 'created', 'test', 'seed context', ?)
  `).run(`ce_${"e".repeat(26)}`, CONTEXT_ID, now);
}

function createHome({ seed = true, config = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "zymail-context-pack-cli-"));
  if (config) writeFileSync(join(home, "config.toml"), "# isolated context pack CLI fixture\n", "utf8");
  if (!seed) return home;
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const db = createDatabase(join(dataDir, "mail.db"));
  initSchema(db);
  seedDatabase(db);
  db.close();
  return home;
}

function writeRequest(home, value, name = "request.json") {
  const inputPath = join(home, name);
  writeFileSync(inputPath, JSON.stringify(value), "utf8");
  return inputPath;
}

function run(home, args, { agentJson = true, direct = false, env = {} } = {}) {
  const invocation = direct ? [SCRIPT, ...args] : [BIN, "context", ...args];
  if (agentJson) invocation.push("--agent-json");
  return spawnSync(process.execPath, invocation, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1", ...env },
  });
}

function parseResult(result) {
  assert.equal(withoutSqliteExperimentalWarning(result.stderr), "", `unexpected stderr: ${result.stderr}`);
  assert.ok(result.stdout.trim(), "CLI must emit one JSON result");
  return JSON.parse(result.stdout);
}

function assertLocalOnly(payload, { localRead = true } = {}) {
  assert.equal(payload.side_effects.local_read, localRead);
  assert.equal(payload.side_effects.local_write, false);
  assert.equal(payload.side_effects.remote_read, false);
  assert.equal(payload.side_effects.remote_write, false);
  assert.equal(payload.side_effects.external_notification, false);
  assert.equal(payload.side_effects.destructive_remote, false);
}

function cleanup(home) {
  rmSync(home, { recursive: true, force: true });
}

test("builds bounded packs for explicit email, thread, situation, and knowledge selectors", () => {
  const home = createHome();
  try {
    const requests = [
      [{ email_id: 1 }, (data) => assert.equal(data.mail.email_id, 1)],
      [{ thread_id: THREAD_ID, max_emails: 1 }, (data) => {
        assert.equal(data.mail.thread_id, THREAD_ID);
        assert.equal(data.mail.count, 1);
        assert.equal(data.mail.truncated, true);
      }],
      [{ situation_id: SITUATION_ID }, (data) => {
        assert.equal(data.situation.situation.situation_id, SITUATION_ID);
        assert.deepEqual(data.situation.links, { email_ids: [1], thread_ids: [THREAD_ID] });
      }],
      [{ context_id: CONTEXT_ID }, (data) => {
        assert.equal(data.context.context.context_id, CONTEXT_ID);
        assert.equal(data.context.linked_situations[0].situation_id, SITUATION_ID);
        assert.equal(data.context.linked_knowledge[0].entry_id, KNOWLEDGE_ID);
        assert.deepEqual(data.context.derived_mail_thread_evidence, {
          email_ids: [1],
          thread_ids: [THREAD_ID],
          email_count: 1,
          thread_count: 1,
          email_returned_count: 1,
          thread_returned_count: 1,
          email_truncated: false,
          thread_truncated: false,
        });
      }],
      [{
        email_id: 1,
        thread_id: THREAD_ID,
        situation_id: SITUATION_ID,
        context_id: CONTEXT_ID,
        include_attachments: true,
        max_chars: 100,
        max_emails: 2,
        max_chars_total: 200,
        max_knowledge_entries: 1,
        max_knowledge_chars: 200,
      }, (data) => {
        assert.deepEqual(data.selection, {
          email_id: 1,
          thread_id: THREAD_ID,
          situation_id: SITUATION_ID,
          knowledge_entry_ids: [],
          context_id: CONTEXT_ID,
        });
      }],
    ];

    for (const [input, check] of requests) {
      const inputPath = writeRequest(home, input);
      const result = run(home, ["pack", "--input", inputPath]);
      assert.equal(result.status, 0, result.stderr);
      const payload = parseResult(result);
      assert.equal(payload.schema_version, 1);
      assert.equal(payload.product, "zy-mail");
      assert.equal(payload.command, "context");
      assert.equal(payload.status, "ready");
      assert.equal(payload.code, "CONTEXT_PACK_READY");
      assertLocalOnly(payload);
      check(payload.data);
    }
  } finally {
    cleanup(home);
  }
});

test("refuses a knowledge selector until an entry point can say who is asking", () => {
  // The pack reads knowledge through the reader that authorises the read, and
  // the reader needs to know the caller. No CLI or MCP entry point asserts an
  // identity yet, so a knowledge selector is refused with a stable code rather
  // than answered from a service that never checked. It resumes when the
  // product opens an epoch-2 database and the entry points carry a principal.
  const home = createHome();
  try {
    const inputPath = writeRequest(home, { knowledge_entry_ids: [KNOWLEDGE_ID] });
    const result = run(home, ["pack", "--input", inputPath]);
    const payload = parseResult(result);
    assert.equal(payload.code, "CONTEXT_PACK_PRINCIPAL_REQUIRED");
    assert.equal(payload.status, "failed");
    assertLocalOnly(payload);
  } finally {
    cleanup(home);
  }
});

test("supports normal dispatch and agent-json envelope without remote side effects", () => {
  const home = createHome();
  try {
    const inputPath = writeRequest(home, { email_id: 1 });
    const normal = run(home, ["pack", "--input", inputPath], { agentJson: false });
    assert.equal(normal.status, 0, normal.stderr);
    const normalData = JSON.parse(normal.stdout);
    assert.equal(normalData.mail.email_id, 1);
    assert.equal(Object.hasOwn(normalData, "side_effects"), true);

    const direct = run(home, ["pack", "--input", inputPath], {
      agentJson: false,
      direct: true,
      env: { ZYMAIL_AGENT_JSON: "1" },
    });
    assert.equal(direct.status, 0, direct.stderr);
    const payload = parseResult(direct);
    assert.equal(payload.code, "CONTEXT_PACK_READY");
    assertLocalOnly(payload);
  } finally {
    cleanup(home);
  }
});

test("rejects an invalid context selector with a stable local-only error", () => {
  const home = createHome();
  try {
    const inputPath = writeRequest(home, { context_id: "context-id" });
    const result = run(home, ["pack", "--input", inputPath]);
    assert.equal(result.status, 1);
    const payload = parseResult(result);
    assert.equal(payload.code, "CONTEXT_PACK_CONTEXT_ID_INVALID");
    assert.equal(payload.message, "context pack context selector is invalid");
    assertLocalOnly(payload);
    assert.doesNotMatch(result.stdout, /context-id|request\.json|\.js:\d+/);
  } finally {
    cleanup(home);
  }
});

test("rejects invalid invocation and input before opening the local database", () => {
  const home = createHome({ seed: false });
  const requestPath = writeRequest(home, { email_id: 1 });
  const cases = [
    ["missing subcommand", []],
    ["unknown subcommand", ["show"]],
    ["missing input", ["pack"]],
    ["missing input value", ["pack", "--input"]],
    ["unknown option", ["pack", "--unknown", "value"]],
    ["duplicate input", ["pack", "--input", requestPath, "--input", requestPath]],
    ["positional argument", ["pack", "extra", "--input", requestPath]],
  ];
  try {
    for (const [name, args] of cases) {
      const result = run(home, args);
      assert.equal(result.status, 1, name);
      const payload = parseResult(result);
      assert.equal(payload.status, "failed", name);
      assertLocalOnly(payload, { localRead: false });
      assert.equal(existsSync(join(home, "data")), false, name);
      assert.doesNotMatch(result.stdout, new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), name);
    }
  } finally {
    cleanup(home);
  }
});

test("does not implicitly migrate an existing database for a read-only pack", () => {
  const home = createHome({ seed: false });
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "mail.db");
  const db = createDatabase(dbPath);
  db.close();
  const inputPath = writeRequest(home, { email_id: 1 });
  try {
    const result = run(home, ["pack", "--input", inputPath]);
    assert.equal(result.status, 1);
    const payload = parseResult(result);
    assert.equal(payload.code, "CONTEXT_PACK_SCHEMA_NOT_READY");
    assert.equal(payload.message, "context pack requires a current local schema");
    assertLocalOnly(payload);

    const readonly = createDatabase(dbPath, { readonly: true });
    try {
      assert.equal(readonly.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get(), undefined);
      assert.equal(readonly.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'office_contexts'").get(), undefined);
    } finally {
      readonly.close();
    }
  } finally {
    cleanup(home);
  }
});

test("reads a current schema without changing journal mode or WAL sidecars", () => {
  const home = createHome();
  const dataDir = join(home, "data");
  const dbPath = join(dataDir, "mail.db");
  const db = createDatabase(dbPath);
  db.exec("PRAGMA journal_mode = DELETE");
  db.close();

  const before = readdirSync(dataDir).sort().map((name) => {
    const stat = statSync(join(dataDir, name));
    return [name, stat.size, stat.mtimeMs];
  });
  const inputPath = writeRequest(home, { context_id: CONTEXT_ID });
  try {
    const result = run(home, ["pack", "--input", inputPath]);
    assert.equal(result.status, 0, result.stderr);
    const payload = parseResult(result);
    assert.equal(payload.code, "CONTEXT_PACK_READY");
    assertLocalOnly(payload);

    const readonly = createDatabase(dbPath, { readonly: true });
    try {
      assert.equal(String(readonly.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(), "delete");
    } finally {
      readonly.close();
    }
    const after = readdirSync(dataDir).sort().map((name) => {
      const stat = statSync(join(dataDir, name));
      return [name, stat.size, stat.mtimeMs];
    });
    assert.deepEqual(after, before);
  } finally {
    cleanup(home);
  }
});

test("rejects unsafe request files and keeps paths, bodies, and secrets out of errors", () => {
  const home = createHome({ seed: false });
  const cases = [];
  const nonObjectPath = join(home, "non-object.json");
  writeFileSync(nonObjectPath, "[]", "utf8");
  cases.push(["non-object", nonObjectPath, "CONTEXT_PACK_INPUT_INVALID"]);
  const invalidJsonPath = join(home, "invalid.json");
  writeFileSync(invalidJsonPath, "{", "utf8");
  cases.push(["invalid json", invalidJsonPath, "CONTEXT_PACK_INPUT_JSON_INVALID"]);
  const invalidUtf8Path = join(home, "invalid-utf8.json");
  writeFileSync(invalidUtf8Path, Buffer.from([0xc3, 0x28]));
  cases.push(["invalid utf8", invalidUtf8Path, "CONTEXT_PACK_INPUT_UTF8_INVALID"]);
  const tooLargePath = join(home, "too-large.json");
  writeFileSync(tooLargePath, Buffer.alloc(1024 * 1024 + 1, 0x20));
  cases.push(["too large", tooLargePath, "CONTEXT_PACK_INPUT_TOO_LARGE"]);
  const validPath = join(home, "valid.json");
  writeFileSync(validPath, JSON.stringify({ email_id: 1 }), "utf8");
  const symlinkPath = join(home, "request-link.json");
  symlinkSync(validPath, symlinkPath);
  cases.push(["symlink", symlinkPath, "CONTEXT_PACK_INPUT_SYMLINK"]);
  try {
    for (const [name, path, code] of cases) {
      const result = run(home, ["pack", "--input", path]);
      assert.equal(result.status, 1, name);
      const payload = parseResult(result);
      assert.equal(payload.code, code, name);
      assert.equal(payload.message.includes(path), false, name);
      assertLocalOnly(payload, { localRead: true });
      assert.doesNotMatch(result.stdout, new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), name);
    }

    const initializedHome = createHome();
    try {
      const secretBody = "private-body-token-cookie";
      writeRequest(initializedHome, { token: secretBody }, "secret.json");
      const unknown = run(initializedHome, ["pack", "--input", join(initializedHome, "secret.json")]);
      assert.equal(unknown.status, 1);
      const unknownPayload = parseResult(unknown);
      assert.equal(unknownPayload.code, "CONTEXT_PACK_FIELD_UNKNOWN");
      assert.doesNotMatch(unknown.stdout, /private-body-token-cookie|token/);
      assert.doesNotMatch(unknown.stdout, /at\s+file:|\.js:\d+/);
      assertLocalOnly(unknownPayload, { localRead: true });
    } finally {
      cleanup(initializedHome);
    }
  } finally {
    cleanup(home);
  }
});

test("sanitizes service failures and exposes a read-only catalog command", () => {
  const home = createHome({ config: false });
  try {
    const missing = writeRequest(home, { email_id: 999999 });
    const result = run(home, ["pack", "--input", missing]);
    assert.equal(result.status, 1);
    const payload = parseResult(result);
    assert.equal(payload.code, "AGENT_CONTEXT_EMAIL_NOT_FOUND");
    assert.equal(payload.message, "Email is not available");
    assert.doesNotMatch(result.stdout, /999999|request\.json|at\s+file:|\.js:\d+/);
    assertLocalOnly(payload);

    const command = getCommand("context");
    assert.ok(command);
    assert.equal(command.group, "data");
    assert.equal(command.script, "context-pack.js");
    assert.deepEqual(command.sideEffectClass, ["READ_LOCAL"]);
    assert.equal(command.supportsAgentJson, true);
    assert.equal(command.inputSchema, "command-input-v1");
    assert.equal(command.resultSchema, "command-result-v1");
    assert.match(command.help, /一步聚合并限长返回/);
    assert.deepEqual(command.subcommands.map(({ name }) => name.split(" ")[0]), [
      "bundle",
      "pack",
    ]);
    assert.equal(COMMAND_CATALOG.filter(({ name }) => name === "context").length, 1);

    const source = readFileSync(SCRIPT, "utf8");
    assert.doesNotMatch(source, /(?:ApiSession|playwright|child_process|\bfetch\s*\(|\bspawn\s*\(|execFile)/i);
  } finally {
    cleanup(home);
  }
});
