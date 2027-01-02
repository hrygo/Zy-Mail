import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { COMMAND_CATALOG } from "../src/adapters/cli/command-catalog.js";
import { declaredSideEffectClasses } from "../src/adapters/cli/side-effects.js";
import {
  CLI_COMMAND_POLICY,
  CLI_POLICY_LEVELS,
  COMMAND_ALIASES,
  SUBCOMMAND_ALIASES,
  classifyZyMailArgv,
  detectShellMetacharacter,
  hasShellMetacharacters,
  isAgentHandoffCaller,
  isHeadlessAgentTransport,
  parseAndClassifyZyMailCommand,
  stripLeadingGlobalFlags,
  tokenizeShellCommand,
} from "../src/domain/agent-handoff/cli-command-policy.js";
import {
  effectiveTriageSql,
  effectiveTriageSqlForAliases,
  nonSpamEmailSqlPredicate,
} from "../src/infrastructure/sqlite/mail-query-sql.js";
import {
  assertAgentRunSourceAllowed,
  assertEmailNotSpam,
  assertThreadNotSpam,
  isEmailSpam,
  isStoredAttachmentPathAllowed,
  isThreadSpam,
} from "../src/services/agent-spam-guard.js";
import { searchMail, searchThreads } from "../src/services/agent-mail-query.js";
import { actionItems, mailStats, relatedMail, senderSummary } from "../src/services/mail-report.js";
import { describeAttachmentText, readAttachmentText } from "../src/services/agent-attachment-read.js";
import { readDailyEvidence } from "../src/services/daily-evidence-read.js";
import {
  registerEmailAttachmentResource,
  registerEmailAttachmentsForEmail,
} from "../src/services/email-attachment-resource.js";
import { readContextBundle } from "../src/services/agent-context-bundle.js";
import { createAgentContextService } from "../src/workspace/agent-context.js";
import { createContextPackService } from "../src/workspace/context-pack.js";
import { newPublicId } from "../src/workspace/ids.js";
import { evaluateAgentCallerGuard, enforceAgentCallerGuard } from "../src/adapters/cli/agent-caller-guard.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN_ZYMAIL = join(REPO_ROOT, "bin/zy-mail.js");
const SCRIPT_QUERY_EMAILS = join(REPO_ROOT, "scripts/pipeline/query-emails.js");
const SCRIPT_MAIL_CONTEXT = join(REPO_ROOT, "scripts/pipeline/mail-context.js");
const SCRIPT_CONTEXT_PACK = join(REPO_ROOT, "scripts/pipeline/context-pack.js");
const SCRIPT_ATTACHMENT_REGISTER = join(REPO_ROOT, "scripts/pipeline/attachment-register.js");
const SCRIPT_TODO_MANAGER = join(REPO_ROOT, "scripts/pipeline/todo-manager.js");

const REMOTE_OR_EXTERNAL_EFFECTS = new Set([
  "WRITE_REMOTE",
  "READ_REMOTE",
  "NOTIFY_EXTERNAL",
  "DESTRUCTIVE_REMOTE",
]);

function runNodeScript(scriptPath, args, env) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: error.status ?? 1,
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? ""),
    };
  }
}

function insertEmail(db, {
  id,
  messageId = `<msg-${id}@example.com>`,
  apiMid = `mid_${id}`,
  threadId = null,
  subject = `Subject ${id}`,
  fromAddr = `sender${id}@example.com`,
  fromName = `Sender ${id}`,
  toAddr = "me@example.com",
  date = "2026-12-20T10:00:00+08:00",
  direction = "inbound",
  textBody = `Body for email ${id}`,
  hasAttachment = 0,
} = {}) {
  db.prepare(`
    INSERT INTO emails (
      id, message_id, api_mid, thread_id, subject, from_addr, from_name,
      to_addr, date, direction, text_body, has_attachment, source, is_read
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'coremail', 0)
  `).run(id, messageId, apiMid, threadId, subject, fromAddr, fromName, toAddr, date, direction, textBody, hasAttachment);
}

function insertClassification(db, { emailId, level = "P1", intent = "work", classifiedBy = "rule" }) {
  db.prepare(`
    INSERT INTO classifications (email_id, level, intent, confidence, classified_by, rule_version)
    VALUES (?, ?, ?, 0.9, ?, 'v1')
  `).run(emailId, level, intent, classifiedBy);
}

function insertTriage(db, { emailId, state }) {
  db.prepare(`
    INSERT INTO email_triage (email_id, state, updated_at)
    VALUES (?, ?, '2026-12-20T10:00:00.000Z')
  `).run(emailId, state);
}

function insertAttachment(db, {
  id,
  emailId,
  filename = `file-${id}.txt`,
  mimeType = "text/plain",
  size = 12,
  parsedPath = null,
  remoteId = `rem_${id}`,
} = {}) {
  db.prepare(`
    INSERT INTO attachments (id, email_id, filename, mime_type, size, parsed_path, remote_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, emailId, filename, mimeType, size, parsedPath, remoteId);
}

function insertActionItem(db, {
  id,
  emailId,
  description = `Task ${id}`,
  deadline = "2026-12-25",
  priority = "high",
  status = "pending",
  feishuTaskId = null,
} = {}) {
  db.prepare(`
    INSERT INTO action_items (id, email_id, description, deadline, priority, status, feishu_task_id, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  `).run(id, emailId, description, deadline, priority, status, feishuTaskId);
}

function withCallerEnv(callerValue, fn) {
  const prevCaller = process.env.ZYMAIL_CALLER;
  if (callerValue === undefined) delete process.env.ZYMAIL_CALLER;
  else process.env.ZYMAIL_CALLER = callerValue;
  try {
    return fn();
  } finally {
    if (prevCaller === undefined) delete process.env.ZYMAIL_CALLER;
    else process.env.ZYMAIL_CALLER = prevCaller;
  }
}

async function withCallerEnvAsync(callerValue, fn) {
  const prevCaller = process.env.ZYMAIL_CALLER;
  if (callerValue === undefined) delete process.env.ZYMAIL_CALLER;
  else process.env.ZYMAIL_CALLER = callerValue;
  try {
    return await fn();
  } finally {
    if (prevCaller === undefined) delete process.env.ZYMAIL_CALLER;
    else process.env.ZYMAIL_CALLER = prevCaller;
  }
}

describe("CLI command policy & COMMAND_CATALOG anti-drift gate", () => {
  it("covers all 55 COMMAND_CATALOG commands, subcommands, aliases, and flagSideEffectClass without drift", () => {
    assert.equal(COMMAND_CATALOG.length, 55, "COMMAND_CATALOG should contain 55 commands");

    const catalogNames = new Set(COMMAND_CATALOG.map((entry) => entry.name));
    const policyNames = new Set(Object.keys(CLI_COMMAND_POLICY));
    assert.deepEqual([...policyNames].sort(), [...catalogNames].sort(), "CLI_COMMAND_POLICY keys must match COMMAND_CATALOG 1:1");

    for (const entry of COMMAND_CATALOG) {
      const policy = CLI_COMMAND_POLICY[entry.name];
      assert.ok(policy, `Missing policy entry for ${entry.name}`);

      // Verify command aliases resolve back to canonical command.
      for (const alias of entry.aliases || []) {
        assert.equal(COMMAND_ALIASES[alias], entry.name, `Missing command alias ${alias} -> ${entry.name}`);
        const aliasRes = classifyZyMailArgv([alias]);
        assert.equal(aliasRes.ok, true);
        assert.equal(aliasRes.command, entry.name);
        assert.equal(aliasRes.scopeKey, `zy-mail:${entry.name}`);
      }

      const subNames = [...new Set((entry.subcommands || []).map((s) => s.name.split(/\s+/)[0]))];
      if (subNames.length > 0) {
        assert.ok(policy.subcommands, `Policy for ${entry.name} must declare subcommands`);
        for (const sub of subNames) {
          assert.ok(
            Object.hasOwn(policy.subcommands, sub),
            `Policy for ${entry.name} is missing subcommand '${sub}'`,
          );
          const classified = classifyZyMailArgv([entry.name, sub]);
          assert.equal(classified.ok, true);
          assert.equal(classified.command, entry.name);
          assert.equal(classified.subcommand, sub);
          assert.equal(classified.scopeKey, `zy-mail:${entry.name}:${sub}`);

          const effects = declaredSideEffectClasses(entry, [sub], sub);
          const hasRemoteOrExternal = [...effects].some((cls) => REMOTE_OR_EXTERNAL_EFFECTS.has(cls));
          const isLocalizedTodoExemption = entry.name === "todo" && (sub === "done" || sub === "skip");

          if (isLocalizedTodoExemption) {
            assert.equal(classified.level, CLI_POLICY_LEVELS.L2, `Localized exemption todo ${sub} must be L2`);
          } else if (hasRemoteOrExternal) {
            assert.equal(
              classified.level,
              CLI_POLICY_LEVELS.L3,
              `Remote/external command ${entry.name} ${sub} (${[...effects].join(",")}) must be L3`,
            );
          }

          if (effects.has("WRITE_LOCAL")) {
            assert.notEqual(
              classified.level,
              CLI_POLICY_LEVELS.L1,
              `Local-write command ${entry.name} ${sub} must never be L1`,
            );
          }
        }
      } else {
        const classified = classifyZyMailArgv([entry.name]);
        assert.equal(classified.ok, true);
        assert.equal(classified.command, entry.name);
        assert.equal(classified.scopeKey, `zy-mail:${entry.name}`);

        const effects = declaredSideEffectClasses(entry, [], undefined);
        const hasRemoteOrExternal = [...effects].some((cls) => REMOTE_OR_EXTERNAL_EFFECTS.has(cls));
        if (hasRemoteOrExternal) {
          assert.equal(
            classified.level,
            CLI_POLICY_LEVELS.L3,
            `Remote/external command ${entry.name} (${[...effects].join(",")}) must be L3`,
          );
        }
        if (effects.has("WRITE_LOCAL")) {
          assert.notEqual(
            classified.level,
            CLI_POLICY_LEVELS.L1,
            `Local-write command ${entry.name} must never be L1`,
          );
        }
      }

      // Verify every flagSideEffectClass entry elevates appropriately.
      for (const flag of Object.keys(entry.flagSideEffectClass || {})) {
        const sampleSub = subNames.length > 0 ? subNames[0] : null;
        const sampleArgs = sampleSub ? [entry.name, sampleSub, flag] : [entry.name, flag];
        const classified = classifyZyMailArgv(sampleArgs);
        const effects = declaredSideEffectClasses(entry, sampleArgs.slice(1), sampleSub);
        const hasRemoteOrExternal = [...effects].some((cls) => REMOTE_OR_EXTERNAL_EFFECTS.has(cls));
        if (hasRemoteOrExternal) {
          assert.equal(
            classified.level,
            CLI_POLICY_LEVELS.L3,
            `Flag ${entry.name} ${flag} (${[...effects].join(",")}) must be L3`,
          );
        }
        if (effects.has("WRITE_LOCAL")) {
          assert.notEqual(
            classified.level,
            CLI_POLICY_LEVELS.L1,
            `Flag ${entry.name} ${flag} with WRITE_LOCAL must never be L1`,
          );
        }
      }
    }

    // Explicit `todo complete` subcommand alias check.
    assert.equal(SUBCOMMAND_ALIASES.todo.complete, "done");
    const todoComplete = classifyZyMailArgv(["todo", "complete", "42"]);
    assert.equal(todoComplete.ok, true);
    assert.equal(todoComplete.level, "L2");
    assert.equal(todoComplete.command, "todo");
    assert.equal(todoComplete.subcommand, "done");
    assert.equal(todoComplete.scopeKey, "zy-mail:todo:done");
  });

  it("rejects shell metacharacters, variable expansions, newlines, and unclosed quotes", () => {
    const forbidden = [
      "zy-mail query stats; rm -rf /",
      "zy-mail query stats & id",
      "zy-mail query stats && echo pwn",
      "zy-mail query stats || echo pwn",
      "zy-mail query stats | cat",
      "zy-mail query search $(whoami)",
      "zy-mail query search $(unclosed",
      "zy-mail query search ${HOME}",
      "zy-mail query search `id`",
      "zy-mail query search %USERPROFILE%",
      "zy-mail query stats > /tmp/out",
      "zy-mail query stats < /etc/passwd",
      "zy-mail query stats\necho hi",
      "zy-mail query stats\recho hi",
      "zy-mail query search 'unclosed",
      "zy-mail query search \"unclosed",
    ];

    for (const cmd of forbidden) {
      assert.equal(hasShellMetacharacters(cmd), true, `Expected rejection for: ${cmd}`);
      const res = parseAndClassifyZyMailCommand(cmd);
      assert.equal(res.ok, false, `Expected parse failure for: ${cmd}`);
      assert.equal(res.level, "L3", `Expected fail-closed L3 for: ${cmd}`);
      assert.equal(res.scopeKey, null);
    }

    assert.equal(detectShellMetacharacter("zy-mail query stats"), null);
    assert.deepEqual(tokenizeShellCommand("zy-mail query search --keyword \"hello world\"").tokens, [
      "zy-mail", "query", "search", "--keyword", "hello world",
    ]);
  });

  it("strips whitelisted leading global flags and rejects unknown leading options or --", () => {
    assert.deepEqual(stripLeadingGlobalFlags(["--agent-json", "--json", "query", "stats"]), {
      ok: true,
      strippedFlags: ["--agent-json", "--json"],
      remaining: ["query", "stats"],
      reason: null,
      invalidFlag: null,
    });

    const leadingFlagOk = parseAndClassifyZyMailCommand("zy-mail --agent-json query stats");
    assert.equal(leadingFlagOk.ok, true);
    assert.equal(leadingFlagOk.level, "L1");
    assert.equal(leadingFlagOk.scopeKey, "zy-mail:query:stats");
    assert.deepEqual(leadingFlagOk.strippedFlags, ["--agent-json"]);

    for (const bad of [
      "zy-mail -- query stats",
      "zy-mail --config /tmp/a query stats",
      "zy-mail -c /tmp/a query stats",
      "zy-mail --agent-json=1 query stats",
      "bash -c 'zy-mail query stats'",
      "sqlite3 ~/.zymail/data/mail.db 'SELECT 1'",
      "zy-mail nonexistent-cmd",
      "zy-mail query unknown-sub",
    ]) {
      const res = parseAndClassifyZyMailCommand(bad);
      assert.equal(res.ok, false, `Expected default-deny for: ${bad}`);
      assert.equal(res.level, "L3", `Expected L3 for: ${bad}`);
    }

    // Executable basename forms & argv array support.
    assert.equal(parseAndClassifyZyMailCommand("/usr/local/bin/zy-mail --json draft prepare --input req.json").level, "L2");
    assert.equal(parseAndClassifyZyMailCommand(["C:\\Users\\a\\zy-mail.cmd", "--agent-json", "todo", "complete", "3"]).scopeKey, "zy-mail:todo:done");
    assert.equal(parseAndClassifyZyMailCommand(["/opt/zy/bin/zy-mail.js", "mail", "context", "--email", "1"]).level, "L1");

    // Send commands return L3 with draft prepare hint.
    const draftSend = parseAndClassifyZyMailCommand("zy-mail draft send dr_1");
    assert.equal(draftSend.level, "L3");
    assert.match(draftSend.hint || "", /zy-mail draft prepare/);

    const legacySend = parseAndClassifyZyMailCommand("zy-mail send --to a@example.com");
    assert.equal(legacySend.level, "L3");
    assert.match(legacySend.hint || "", /zy-mail draft prepare/);

    // Env caller helpers.
    assert.equal(isAgentHandoffCaller({ ZYMAIL_CALLER: "desktop-agent-handoff" }), true);
    assert.equal(isAgentHandoffCaller({ ZYMAIL_CALLER: "cli" }), false);
    assert.equal(isHeadlessAgentTransport({ ZYMAIL_AGENT_TRANSPORT: "headless" }), true);
    assert.equal(isHeadlessAgentTransport({ ZYMAIL_AGENT_TRANSPORT: "acp" }), false);
  });
});

describe("nonSpamEmailSqlPredicate, agent-spam-guard, and all read modules", () => {
  let ctx;

  beforeEach(() => {
    ctx = createIsolatedAgentTestContext();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it("does not shadow outer alias `e` in `FROM emails e` when DB has both spam and normal emails", () => {
    const { db } = ctx;
    // 1: normal email
    insertEmail(db, { id: 1, subject: "Normal report" });
    insertClassification(db, { emailId: 1, level: "P1", intent: "work" });
    // 2: spam via email_triage
    insertEmail(db, { id: 2, subject: "Triage spam" });
    insertTriage(db, { emailId: 2, state: "spam" });
    // 3: spam via classification intent (no triage row)
    insertEmail(db, { id: 3, subject: "Classified spam" });
    insertClassification(db, { emailId: 3, level: "P2", intent: "spam" });
    // 4: classified spam, manually overridden to open in email_triage -> NOT spam
    insertEmail(db, { id: 4, subject: "Rescued from spam" });
    insertClassification(db, { emailId: 4, level: "P2", intent: "spam" });
    insertTriage(db, { emailId: 4, state: "open" });

    assert.equal(effectiveTriageSql(), effectiveTriageSqlForAliases());
    assert.throws(() => nonSpamEmailSqlPredicate("e_spam"), TypeError);
    assert.throws(() => nonSpamEmailSqlPredicate("e; DROP TABLE emails"), TypeError);

    const rows = db.prepare(`
      SELECT e.id
      FROM emails e
      WHERE ${nonSpamEmailSqlPredicate("e")}
      ORDER BY e.id ASC
    `).all();
    assert.deepEqual(rows.map((r) => r.id), [1, 4]);

    assert.equal(isEmailSpam(db, 1), false);
    assert.equal(isEmailSpam(db, 2), true);
    assert.equal(isEmailSpam(db, 3), true);
    assert.equal(isEmailSpam(db, 4), false);
    assert.equal(isEmailSpam(db, 999), false);
  });

  it("enforces create & continue dual-mode source validation and fail-closed attachment reverse-auth", () => {
    const { db, attachmentRoot } = ctx;
    // Normal email 10 (isolated, thread_id = NULL)
    insertEmail(db, { id: 10, threadId: null, subject: "Standalone normal" });
    // Spam email 11
    insertEmail(db, { id: 11, threadId: null, subject: "Standalone spam" });
    insertTriage(db, { emailId: 11, state: "spam" });
    // Clean thread: 12 + 13
    insertEmail(db, { id: 12, threadId: "th_clean", subject: "Clean thread 1" });
    insertEmail(db, { id: 13, threadId: "th_clean", subject: "Clean thread 2" });
    // Mixed thread (normal + spam): 14 + 15
    insertEmail(db, { id: 14, threadId: "th_mixed", subject: "Mixed normal" });
    insertEmail(db, { id: 15, threadId: "th_mixed", subject: "Mixed spam" });
    insertClassification(db, { emailId: 15, level: "P2", intent: "spam" });

    // Attachments on disk
    const normalFile = join(attachmentRoot, "2026", "normal.txt");
    const spamFile = join(attachmentRoot, "2026", "spam.txt");
    const sharedFile = join(attachmentRoot, "2026", "shared.txt");
    const orphanFile = join(attachmentRoot, "2026", "orphan.txt");
    const outsideFile = join(ctx.caseRoot, "outside.txt");
    const escapingLink = join(attachmentRoot, "2026", "escape-link.txt");
    mkdirSync(join(attachmentRoot, "2026"), { recursive: true });
    writeFileSync(normalFile, "hello normal");
    writeFileSync(spamFile, "hello spam");
    writeFileSync(sharedFile, "shared bytes");
    writeFileSync(orphanFile, "orphan bytes");
    writeFileSync(outsideFile, "outside secret");
    symlinkSync(outsideFile, escapingLink);

    insertAttachment(db, { id: 100, emailId: 10, filename: "normal.txt", parsedPath: "2026/normal.txt" });
    insertAttachment(db, { id: 101, emailId: 11, filename: "spam.txt", parsedPath: "2026/spam.txt" });
    insertAttachment(db, { id: 102, emailId: 10, filename: "shared.txt", parsedPath: "2026/shared.txt" });
    insertAttachment(db, { id: 103, emailId: 11, filename: "shared.txt", parsedPath: "2026/shared.txt" });

    // --- create mode: email & all_attachments ---
    assert.deepEqual(assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "email", meta: { emailId: 10 } }), {
      emailId: 10, threadId: null, attachmentId: null, emailIds: [],
    });
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "email", meta: {} }),
      (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "all_attachments", meta: { emailId: 999 } }),
      (err) => err.code === "AGENT_SOURCE_NOT_FOUND" && err.status === 404,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "email", meta: { emailId: 11 } }),
      (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
    );

    // --- create mode: attachment ---
    assert.deepEqual(assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "attachment", meta: { attachmentId: 100 } }), {
      emailId: 10, threadId: null, attachmentId: 100, emailIds: [],
    });
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "attachment", meta: { attachmentId: 100, emailId: 12 } }),
      (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "attachment", meta: { attachmentId: 999 } }),
      (err) => err.code === "AGENT_SOURCE_NOT_FOUND" && err.status === 404,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "attachment", meta: { attachmentId: 101 } }),
      (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
    );

    // --- create mode: thread ---
    assert.deepEqual(assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "thread", meta: { threadId: "th_clean", emailId: 13 } }), {
      emailId: 13, threadId: "th_clean", attachmentId: null, emailIds: [],
    });
    // Isolated single email with thread_id IS NULL
    assert.deepEqual(assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "thread", meta: { emailId: 10 } }), {
      emailId: 10, threadId: null, attachmentId: null, emailIds: [],
    });
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "thread", meta: {} }),
      (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "thread", meta: { threadId: "th_clean", emailId: 10 } }),
      (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "thread", meta: { threadId: "th_missing" } }),
      (err) => err.code === "AGENT_SOURCE_NOT_FOUND" && err.status === 404,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "thread", meta: { threadId: "th_mixed" } }),
      (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "thread", meta: { emailId: 14 } }),
      (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
    );

    // --- create mode: daily_schedule ---
    assert.deepEqual(assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "daily_schedule" }), {
      emailId: null, threadId: null, attachmentId: null, emailIds: [],
    });
    assert.deepEqual(assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "daily_schedule", meta: { emailIds: [13, 10, 13] } }), {
      emailId: null, threadId: null, attachmentId: null, emailIds: [10, 13],
    });
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "daily_schedule", meta: { emailIds: "bad" } }),
      (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "daily_schedule", meta: { emailIds: [10, -1] } }),
      (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "daily_schedule", meta: { emailIds: [10, 999] } }),
      (err) => err.code === "AGENT_SOURCE_NOT_FOUND" && err.status === 404,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "create", sourceKind: "daily_schedule", meta: { emailIds: [10, 11] } }),
      (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
    );

    // --- continue mode ---
    assert.deepEqual(assertAgentRunSourceAllowed(db, {
      mode: "continue",
      run: { email_id: 10, thread_id: "th_clean", attachment_id: 100, email_ids_json: "[10,12]" },
    }), { ok: true });
    // Deleted records are skipped without 404
    assert.deepEqual(assertAgentRunSourceAllowed(db, {
      mode: "continue",
      run: { email_id: 9999, thread_id: "th_deleted", attachment_id: 9999, email_ids_json: "[9999]" },
    }), { ok: true });
    // Corrupted / non-array email_ids_json fails closed
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "continue", run: { email_ids_json: "{\"not\":\"array\"}" } }),
      (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
    );
    // Email marked spam after round 1 blocks continue
    insertTriage(db, { emailId: 10, state: "spam" });
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "continue", run: { email_id: 10 } }),
      (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
    );
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "continue", run: { attachment_id: 100 } }),
      (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
    );
    // Reset email 10 back to open for attachment reverse-auth assertions
    db.prepare("DELETE FROM email_triage WHERE email_id = 10").run();

    // --- L1 attachment reverse-auth ---
    assert.equal(isStoredAttachmentPathAllowed(db, normalFile, { attachmentRoot }), true);
    assert.equal(isStoredAttachmentPathAllowed(db, spamFile, { attachmentRoot }), false);
    assert.equal(isStoredAttachmentPathAllowed(db, sharedFile, { attachmentRoot }), false);
    assert.equal(isStoredAttachmentPathAllowed(db, orphanFile, { attachmentRoot }), false);
    assert.equal(isStoredAttachmentPathAllowed(db, outsideFile, { attachmentRoot }), false);
    assert.equal(isStoredAttachmentPathAllowed(db, escapingLink, { attachmentRoot }), false);
    assert.equal(isThreadSpam(db, "th_mixed"), true);
    assert.equal(isThreadSpam(db, "th_clean"), false);
    assert.throws(() => assertEmailNotSpam(db, 11), (e) => e.code === "SPAM_BLOCKED");
    assert.throws(() => assertThreadNotSpam(db, "th_mixed"), (e) => e.code === "SPAM_BLOCKED");
  });

  it("blocks/filters spam across all 8 read modules and workspace context-pack under desktop-agent-handoff", async () => {
    const { db, attachmentRoot } = ctx;
    // Normal email 20 (clean thread)
    insertEmail(db, { id: 20, threadId: "th_ok", subject: "Quarterly plan alpha", fromAddr: "alice@example.com", hasAttachment: 1 });
    insertClassification(db, { emailId: 20, level: "P0", intent: "work" });
    // Spam email 21 (standalone)
    insertEmail(db, { id: 21, threadId: "th_spam_only", subject: "Quarterly plan spam", fromAddr: "alice@example.com", hasAttachment: 1 });
    insertTriage(db, { emailId: 21, state: "spam" });
    // Mixed thread: 22 (normal) + 23 (spam)
    insertEmail(db, { id: 22, threadId: "th_poison", subject: "Mixed thread normal" });
    insertEmail(db, { id: 23, threadId: "th_poison", subject: "Mixed thread spam" });
    insertClassification(db, { emailId: 23, level: "P2", intent: "spam" });

    insertActionItem(db, { id: 1, emailId: 20, description: "Normal action" });
    insertActionItem(db, { id: 2, emailId: 21, description: "Spam action" });

    mkdirSync(join(attachmentRoot, "2026"), { recursive: true });
    writeFileSync(join(attachmentRoot, "2026", "ok.txt"), "normal attachment text");
    writeFileSync(join(attachmentRoot, "2026", "bad.txt"), "spam attachment text");
    insertAttachment(db, { id: 200, emailId: 20, filename: "ok.txt", parsedPath: "2026/ok.txt" });
    insertAttachment(db, { id: 201, emailId: 21, filename: "bad.txt", parsedPath: "2026/bad.txt" });

    await withCallerEnvAsync("desktop-agent-handoff", async () => {
      // 1. agent-mail-query.js (searchMail + searchThreads)
      const searchRes = searchMail(db, { limit: 20 });
      assert.deepEqual(searchRes.results.map((r) => r.id).sort((a, b) => a - b), [20, 22]);
      const spamSearch = searchMail(db, { triageState: "spam", limit: 20 });
      assert.equal(spamSearch.count, 0);
      const threadRes = searchThreads(db, { limit: 20 });
      assert.deepEqual(threadRes.results.map((r) => r.thread_id), ["th_ok"]);

      // 2. mail-report.js (mailStats, actionItems, senderSummary, relatedMail)
      const stats = mailStats({ db });
      assert.equal(stats.total, 2);
      assert.equal(stats.attachmentCount, 1);
      const act = actionItems({ db, status: "pending" });
      assert.deepEqual(act.items.map((i) => i.email_id), [20]);
      const senders = senderSummary({ db });
      const alice = senders.senders.find((s) => s.from_addr === "alice@example.com");
      assert.equal(alice.total, 1);
      assert.throws(() => relatedMail({ db, id: 21 }), (e) => e.code === "SPAM_BLOCKED");
      const rel = relatedMail({ db, id: 20 });
      assert.equal(rel.sameSender.some((r) => r.id === 21), false);
      assert.equal(rel.keywordOverlap.some((r) => r.id === 21), false);
      assert.equal(rel.sharedActions.some((r) => r.email_id === 21), false);

      // 3. agent-attachment-read.js
      assert.equal(describeAttachmentText(db, { attachment_id: 200 }, { root: attachmentRoot }).text_state, "parsed");
      assert.equal(readAttachmentText(db, { attachment_id: 200 }, { root: attachmentRoot }).text, "normal attachment text");
      assert.throws(() => describeAttachmentText(db, { attachment_id: 201 }, { root: attachmentRoot }), (e) => e.code === "SPAM_BLOCKED");
      assert.throws(() => readAttachmentText(db, { attachment_id: 201 }, { root: attachmentRoot }), (e) => e.code === "SPAM_BLOCKED");

      // 4. daily-evidence-read.js
      const mockBriefing = {
        run_id: "run_1",
        emails: [
          { mail_index: 20, message_id: "<msg-20@example.com>", attachments: [{ attachment_id: 200 }] },
          { mail_index: 21, message_id: "<msg-21@example.com>", attachments: [{ attachment_id: 201 }] },
        ],
      };
      const principal = { principal_id: "local-cli" };
      const signer = { sign: () => "sig" };
      assert.throws(
        () => readDailyEvidence({ db, input: { run_id: "run_1", attachment_id: 201 }, principal, runContext: { briefing: mockBriefing }, signer, root: attachmentRoot }),
        (e) => e.code === "SPAM_BLOCKED",
      );
      assert.throws(
        () => readDailyEvidence({ db, input: { run_id: "run_1", message_id: "<msg-21@example.com>" }, principal, runContext: { briefing: mockBriefing }, signer, root: attachmentRoot }),
        (e) => e.code === "SPAM_BLOCKED",
      );

      // 5. email-attachment-resource.js
      await assert.rejects(
        () => registerEmailAttachmentResource({ db, attachmentId: 201, root: attachmentRoot }),
        (e) => e.code === "SPAM_BLOCKED",
      );
      await assert.rejects(
        () => registerEmailAttachmentsForEmail({ db, emailId: 21 }),
        (e) => e.code === "SPAM_BLOCKED",
      );

      // 6. src/workspace/agent-context.js
      const agentCtx = createAgentContextService({ db });
      assert.equal(agentCtx.readEmail({ email_id: 20 }).email_id, 20);
      assert.throws(() => agentCtx.readEmail({ email_id: 21 }), (e) => e.code === "SPAM_BLOCKED");
      assert.throws(() => agentCtx.readThread({ thread_id: "th_poison" }), (e) => e.code === "SPAM_BLOCKED");
      assert.throws(() => agentCtx.readThread({ email_id: 22 }), (e) => e.code === "SPAM_BLOCKED");

      // 7. src/infrastructure/sqlite/agent-context-bundle.js (via facade)
      assert.equal(readContextBundle(db, { emailId: 20, attachmentRoot }).focus_email_id, 20);
      assert.throws(() => readContextBundle(db, { emailId: 21, attachmentRoot }), (e) => e.code === "SPAM_BLOCKED");
      assert.throws(() => readContextBundle(db, { emailId: 22, attachmentRoot }), (e) => e.code === "SPAM_BLOCKED");
      assert.throws(() => readContextBundle(db, { threadId: "th_poison", attachmentRoot }), (e) => e.code === "SPAM_BLOCKED");

      // 8. src/workspace/context-pack.js (situation_id & context_id derived email_ids/thread_ids filtering)
      const stubSituationService = {
        get: (situationId) => ({
          situation: {
            schema_version: 1,
            situation_id: situationId,
            version: 1,
            title: "Test situation",
            description: "desc",
            priority: "P1",
            status: "open",
            created_at: "2026-12-20T00:00:00.000Z",
            updated_at: "2026-12-20T00:00:00.000Z",
          },
          links: {
            email_ids: [20, 21],
            thread_ids: ["th_ok", "th_poison", "th_spam_only"],
          },
          history: [],
        }),
      };
      const stubContextService = {
        get: ({ context_id }) => ({
          context: {
            schema_version: 1,
            context_id,
            version: 1,
            kind: "project",
            title: "Test context",
            summary: "sum",
            status: "active",
            situation_count: 1,
            knowledge_count: 0,
            created_at: "2026-12-20T00:00:00.000Z",
            updated_at: "2026-12-20T00:00:00.000Z",
          },
          linked_situations: [],
          linked_knowledge: [],
          derived_mail_thread_evidence: {
            email_ids: [20, 21, 23],
            thread_ids: ["th_ok", "th_poison"],
            email_count: 3,
            thread_count: 2,
          },
          timeline: [],
          detail: {},
        }),
      };
      const stubReadService = { read: () => ({ items: [] }) };
      const packSvc = createContextPackService({
        db,
        agentContextService: agentCtx,
        situationService: stubSituationService,
        readService: stubReadService,
        contextService: stubContextService,
      });
      const pack = packSvc.getContextPack({
        situation_id: newPublicId("sit"),
        context_id: newPublicId("ctx"),
      });
      assert.deepEqual(pack.situation.links.email_ids, [20]);
      assert.deepEqual(pack.situation.links.thread_ids, ["th_ok"]);
      assert.deepEqual(pack.context.derived_mail_thread_evidence.email_ids, [20]);
      assert.deepEqual(pack.context.derived_mail_thread_evidence.thread_ids, ["th_ok"]);
      assert.equal(pack.context.derived_mail_thread_evidence.email_count, 1);
      assert.equal(pack.context.derived_mail_thread_evidence.thread_count, 1);
    });
  });

  it("enforces SPAM_BLOCKED with command-result-v1 envelope in pipeline scripts", () => {
    const { db, attachmentRoot, env } = ctx;
    insertEmail(db, { id: 30, threadId: "th_norm", subject: "Clean mail" });
    insertEmail(db, { id: 31, threadId: "th_bad", subject: "Spam mail" });
    insertTriage(db, { emailId: 31, state: "spam" });
    insertEmail(db, { id: 32, threadId: "th_bad", subject: "Normal sibling in bad thread" });
    mkdirSync(join(attachmentRoot, "2026"), { recursive: true });
    writeFileSync(join(attachmentRoot, "2026", "spam-att.txt"), "spam bytes");
    insertAttachment(db, { id: 301, emailId: 31, filename: "spam-att.txt", parsedPath: "2026/spam-att.txt" });

    const handoffEnv = { ...env, ZYMAIL_CALLER: "desktop-agent-handoff" };

    // query-emails.js show (spam) --agent-json
    const showSpam = runNodeScript(SCRIPT_QUERY_EMAILS, ["show", "31", "--agent-json"], handoffEnv);
    assert.equal(showSpam.status, 1);
    const showEnvelope = JSON.parse(showSpam.stdout);
    assert.equal(showEnvelope.schema_version, 1);
    assert.equal(showEnvelope.code, "SPAM_BLOCKED");

    // query-emails.js thread (mixed thread via normal sibling id 32) --agent-json
    const threadSpam = runNodeScript(SCRIPT_QUERY_EMAILS, ["thread", "32", "--agent-json"], handoffEnv);
    assert.equal(threadSpam.status, 1);
    const threadEnvelope = JSON.parse(threadSpam.stdout);
    assert.equal(threadEnvelope.schema_version, 1);
    assert.equal(threadEnvelope.code, "SPAM_BLOCKED");

    // query-emails.js show (normal) succeeds
    const showOk = runNodeScript(SCRIPT_QUERY_EMAILS, ["show", "30"], handoffEnv);
    assert.equal(showOk.status, 0);
    assert.equal(JSON.parse(showOk.stdout).email.id, 30);

    // mail-context.js SAFE_MESSAGES passes SPAM_BLOCKED through
    const mailCtxSpam = runNodeScript(SCRIPT_MAIL_CONTEXT, ["context", "--email", "31", "--agent-json"], handoffEnv);
    assert.equal(mailCtxSpam.status, 1);
    assert.equal(JSON.parse(mailCtxSpam.stdout).code, "SPAM_BLOCKED");

    // context-pack.js bundle SAFE_MESSAGES passes SPAM_BLOCKED through
    const bundleSpam = runNodeScript(SCRIPT_CONTEXT_PACK, ["bundle", "--email", "31", "--agent-json"], handoffEnv);
    assert.equal(bundleSpam.status, 1);
    assert.equal(JSON.parse(bundleSpam.stdout).code, "SPAM_BLOCKED");

    // attachment-register.js (text & register) passes SPAM_BLOCKED through
    const attTextSpam = runNodeScript(SCRIPT_ATTACHMENT_REGISTER, ["text", "--id", "301", "--agent-json"], handoffEnv);
    assert.equal(attTextSpam.status, 1);
    assert.equal(JSON.parse(attTextSpam.stdout).code, "SPAM_BLOCKED");

    const attRegSpam = runNodeScript(SCRIPT_ATTACHMENT_REGISTER, ["register", "--id", "301", "--agent-json"], handoffEnv);
    assert.equal(attRegSpam.status, 1);
    assert.equal(JSON.parse(attRegSpam.stdout).code, "SPAM_BLOCKED");
  });

  it("unconditionally short-circuits Feishu remote writes in todo-manager.js under desktop-agent-handoff (agent-json & human CLI)", () => {
    const { db, zymailHome, caseRoot, env } = ctx;
    insertEmail(db, { id: 40, subject: "Task source" });
    insertActionItem(db, { id: 401, emailId: 40, description: "Agent JSON done task", feishuTaskId: "feishu_guid_1" });
    insertActionItem(db, { id: 402, emailId: 40, description: "Human CLI done task", feishuTaskId: "feishu_guid_2" });
    insertActionItem(db, { id: 403, emailId: 40, description: "Agent JSON skip task", feishuTaskId: "feishu_guid_3" });
    insertActionItem(db, { id: 404, emailId: 40, description: "Human CLI skip task", feishuTaskId: "feishu_guid_4" });

    // Enable Feishu in isolated config.toml so normal mode WOULD call lark-cli.
    writeFileSync(join(zymailHome, "config.toml"), `
[feishu]
webhook = "https://open.feishu.cn/open-apis/bot/v2/hook/test"
`);

    // Put a canary `lark-cli` executable on PATH that records any invocation.
    const fakeBinDir = join(caseRoot, "fake-bin");
    const canaryPath = join(caseRoot, "lark-cli-invoked.txt");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeLark = join(fakeBinDir, "lark-cli");
    writeFileSync(fakeLark, `#!/bin/sh\necho "invoked:$*" >> "${canaryPath}"\nexit 0\n`);
    chmodSync(fakeLark, 0o755);

    const handoffEnv = {
      ...env,
      PATH: `${fakeBinDir}:${env.PATH || ""}`,
      ZYMAIL_CALLER: "desktop-agent-handoff",
    };

    // 1. --agent-json done
    const r1 = runNodeScript(SCRIPT_TODO_MANAGER, ["done", "401", "--outcome", "finished", "--agent-json"], handoffEnv);
    assert.equal(r1.status, 0, r1.stderr);
    const e1 = JSON.parse(r1.stdout);
    assert.equal(e1.code, "TODO_DONE");
    assert.equal(e1.side_effects.remote_write, false);
    assert.equal(e1.side_effects.local_write, true);
    assert.equal(e1.data.feishu, "not_attempted");

    // 2. human CLI done
    const r2 = runNodeScript(SCRIPT_TODO_MANAGER, ["done", "402", "--outcome", "finished-human"], handoffEnv);
    assert.equal(r2.status, 0, r2.stderr);

    // 3. --agent-json skip
    const r3 = runNodeScript(SCRIPT_TODO_MANAGER, ["skip", "403", "--agent-json"], handoffEnv);
    assert.equal(r3.status, 0, r3.stderr);
    const e3 = JSON.parse(r3.stdout);
    assert.equal(e3.code, "TODO_SKIPPED");
    assert.equal(e3.side_effects.remote_write, false);
    assert.equal(e3.data.feishu, "not_attempted");

    // 4. human CLI skip
    const r4 = runNodeScript(SCRIPT_TODO_MANAGER, ["skip", "404"], handoffEnv);
    assert.equal(r4.status, 0, r4.stderr);

    // Verify local statuses updated and lark-cli was NEVER invoked.
    const statuses = db.prepare("SELECT id, status FROM action_items WHERE id IN (401, 402, 403, 404) ORDER BY id")
      .all()
      .map((r) => ({ id: r.id, status: r.status }));
    assert.deepEqual(statuses, [
      { id: 401, status: "done" },
      { id: 402, status: "done" },
      { id: 403, status: "skipped" },
      { id: 404, status: "skipped" },
    ]);
    assert.equal(existsSync(canaryPath), false, "lark-cli must never be invoked under desktop-agent-handoff");
  });

  it("enforces agent-caller-guard in CLI router for ACP and headless modes", () => {
    // Unit-level guard checks
    assert.equal(evaluateAgentCallerGuard({ rawArgv: ["draft", "send", "dr_1"], env: {} }).allowed, true);
    assert.equal(
      evaluateAgentCallerGuard({ rawArgv: ["query", "stats"], env: { ZYMAIL_CALLER: "desktop-agent-handoff" } }).allowed,
      true,
    );
    assert.equal(
      evaluateAgentCallerGuard({ rawArgv: ["draft", "prepare"], env: { ZYMAIL_CALLER: "desktop-agent-handoff", ZYMAIL_AGENT_TRANSPORT: "acp" } }).allowed,
      true,
    );
    const headlessL2 = evaluateAgentCallerGuard({
      rawArgv: ["draft", "create", "--input", "x.json"],
      env: { ZYMAIL_CALLER: "desktop-agent-handoff", ZYMAIL_AGENT_TRANSPORT: "headless" },
    });
    assert.equal(headlessL2.allowed, false);
    assert.equal(headlessL2.code, "HEADLESS_READONLY_VIOLATION");

    // Enforce output shape without exiting process
    let capturedStdout = "";
    const enforced = enforceAgentCallerGuard({
      rawArgv: ["--agent-json", "draft", "send", "dr_1"],
      cmd: "draft",
      agentJson: true,
      env: { ZYMAIL_CALLER: "desktop-agent-handoff", ZYMAIL_AGENT_TRANSPORT: "acp" },
      stdout: { write: (s) => { capturedStdout += s; } },
      exit: () => {},
    });
    assert.equal(enforced.blocked, true);
    const parsedEnforced = JSON.parse(capturedStdout);
    assert.equal(parsedEnforced.status, "blocked");
    assert.equal(parsedEnforced.code, "AGENT_CLI_POLICY_BLOCKED");
    assert.match(parsedEnforced.message, /zy-mail draft prepare/);

    // End-to-end bin/zy-mail.js -> router.js enforcement
    const acpEnv = { ...ctx.env, ZYMAIL_CALLER: "desktop-agent-handoff", ZYMAIL_AGENT_TRANSPORT: "acp" };
    const headlessEnv = { ...ctx.env, ZYMAIL_CALLER: "desktop-agent-handoff", ZYMAIL_AGENT_TRANSPORT: "headless" };

    // L1 allowed in both ACP and headless
    const l1Acp = runNodeScript(BIN_ZYMAIL, ["version", "--agent-json"], acpEnv);
    assert.equal(l1Acp.status, 0, l1Acp.stderr);
    const l1Headless = runNodeScript(BIN_ZYMAIL, ["version", "--agent-json"], headlessEnv);
    assert.equal(l1Headless.status, 0, l1Headless.stderr);

    // L3 blocked in ACP before dispatch
    const l3Send = runNodeScript(BIN_ZYMAIL, ["draft", "send", "dr_1", "--agent-json"], acpEnv);
    assert.equal(l3Send.status, 1);
    const l3SendEnv = JSON.parse(l3Send.stdout);
    assert.equal(l3SendEnv.status, "blocked");
    assert.equal(l3SendEnv.code, "AGENT_CLI_POLICY_BLOCKED");
    assert.match(l3SendEnv.message, /zy-mail draft prepare/);

    // L3 flag override (`doctor --online`, `query delivery --reconcile`) blocked before dispatch
    const l3Flag = runNodeScript(BIN_ZYMAIL, ["doctor", "--online", "--agent-json"], acpEnv);
    assert.equal(l3Flag.status, 1);
    assert.equal(JSON.parse(l3Flag.stdout).code, "AGENT_CLI_POLICY_BLOCKED");

    // L2 blocked in headless mode with HEADLESS_READONLY_VIOLATION
    const l2HeadlessDraft = runNodeScript(BIN_ZYMAIL, ["draft", "create", "--agent-json"], headlessEnv);
    assert.equal(l2HeadlessDraft.status, 1);
    const l2HeadlessDraftEnv = JSON.parse(l2HeadlessDraft.stdout);
    assert.equal(l2HeadlessDraftEnv.status, "blocked");
    assert.equal(l2HeadlessDraftEnv.code, "HEADLESS_READONLY_VIOLATION");

    const l2HeadlessTodo = runNodeScript(BIN_ZYMAIL, ["todo", "done", "1", "--agent-json"], headlessEnv);
    assert.equal(l2HeadlessTodo.status, 1);
    assert.equal(JSON.parse(l2HeadlessTodo.stdout).code, "HEADLESS_READONLY_VIOLATION");
  });
});
