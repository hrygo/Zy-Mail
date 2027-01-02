import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { writeMockNodeInlineLauncher } from "./helpers/mock-agent-launcher.js";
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
  isZyMailExecutableToken,
  parseAndClassifyZyMailCommand,
  stripLeadingGlobalFlags,
  tokenizeShellCommand,
} from "../src/domain/agent-handoff/cli-command-policy.js";
import {
  effectiveTriageSql,
  effectiveTriageSqlForAliases,
  isKnowledgeSourceSpam,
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
import { createSituationService } from "../src/workspace/situations.js";
import { createContextService } from "../src/workspace/contexts.js";
import { newPublicId } from "../src/workspace/ids.js";
import { dailyActionCandidates, listActionItems, readActionItem } from "../src/infrastructure/sqlite/action-item-store.js";
import { resolveContactQuery } from "../src/services/contact-directory.js";
import { lookupTargetSubject } from "../src/services/thread-subject-advisory.js";
import { recordAgentRunArtifact } from "../src/services/agent-artifact-recorder.js";
import { evaluateAgentCallerGuard, enforceAgentCallerGuard } from "../src/adapters/cli/agent-caller-guard.js";
import { readCommandJsonRequest } from "../src/adapters/cli/json-input.js";
import {
  buildAgentChildEnv,
  ensureManagedCliShimDir,
  isPathInsideOrEqual,
  quoteWindowsCmdInvocation,
  terminateProcessTree,
} from "../src/adapters/sidecar/services/agent-runtime/env-builder.js";
import {
  TurnPermissionController,
  classifyToolCallPermission,
} from "../src/adapters/sidecar/services/agent-runtime/permission-policy.js";
import { importLocalAttachment } from "../src/services/local-attachment-resource.js";
import { createObjectStore } from "../src/workspace/object-store.js";
import { createKnowledgeSourceCapture } from "../src/knowledge/source-capture.js";
import { createReadService } from "../src/knowledge/read.js";
import { createSearchService } from "../src/knowledge/search.js";
import { createTermService } from "../src/knowledge/terms.js";
import { readDailyAnalysisInput } from "../src/services/daily-analysis-read.js";
import { readLocalDailyContext } from "../src/services/daily-context-runtime.js";
import { prepareDailyAnalysisContext, readDailyContextPage } from "../src/services/daily-analysis-context.js";
import { buildAnalysisScaffold, buildDailyAnalysisPack } from "../src/services/daily-analysis-pack.js";
import { planDailyRunShards } from "../src/services/daily-analysis-shards.js";
import { issueDailySourceContext } from "../src/services/daily-source-context.js";
import { sanitizeHumanComposeHtml } from "../src/infrastructure/draft/html-sanitizer.js";
import {
  assertAgentWorkspacePath,
  hasSymlinkSegmentInsideRoot,
  isForbiddenZymailWriteTarget,
} from "../src/services/agent-workspace-path.js";
import { resolveCallerPaths } from "../src/adapters/cli/context.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { runInProcessAgentScript } from "../src/adapters/cli/script-runner.js";
import { sanitizeDisplayText, sanitizeToolTitle } from "../src/adapters/sidecar/services/agent-runtime/utils.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN_ZYMAIL = join(REPO_ROOT, "bin/zy-mail.js");
const SCRIPT_QUERY_EMAILS = join(REPO_ROOT, "scripts/pipeline/query-emails.js");
const SCRIPT_MAIL_CONTEXT = join(REPO_ROOT, "scripts/pipeline/mail-context.js");
const SCRIPT_CONTEXT_PACK = join(REPO_ROOT, "scripts/pipeline/context-pack.js");
const SCRIPT_ATTACHMENT_REGISTER = join(REPO_ROOT, "scripts/pipeline/attachment-register.js");
const SCRIPT_TODO_MANAGER = join(REPO_ROOT, "scripts/pipeline/todo-manager.js");
const SCRIPT_EMAIL_TEMPLATES = join(REPO_ROOT, "scripts/pipeline/email-templates.js");
const SCRIPT_DRAFTS = join(REPO_ROOT, "scripts/pipeline/drafts.js");
const SCRIPT_PIPELINE_CONTROL = join(REPO_ROOT, "scripts/pipeline/pipeline-control.js");
const SCRIPT_KNOWLEDGE = join(REPO_ROOT, "scripts/pipeline/knowledge.js");
const SCRIPT_SITUATIONS = join(REPO_ROOT, "scripts/pipeline/situations.js");
const SCRIPT_TOPICS = join(REPO_ROOT, "scripts/pipeline/topics.js");

function trySymlinkFile(target, linkPath) {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (err) {
    if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) return false;
    throw err;
  }
}

function trySymlinkDirCrossPlatform(target, linkPath) {
  try {
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (err) {
    if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) return false;
    throw err;
  }
}

function symlinkDirCrossPlatform(target, linkPath) {
  symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

const REMOTE_OR_EXTERNAL_EFFECTS = new Set([
  "WRITE_REMOTE",
  "READ_REMOTE",
  "NOTIFY_EXTERNAL",
  "DESTRUCTIVE_REMOTE",
]);

function runNodeScript(scriptPath, args, env, { cwd = REPO_ROOT, input = undefined } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd,
      env,
      input,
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
      "zy-mail query search $OPENAI_API_KEY",
      "zy-mail doctor $'--online'",
      "zy-mail query search `id`",
      "zy-mail query search !VAR!",
      "zy-mail query search %USERPROFILE%",
      "zy-mail query search %MY VAR%",
      "zy-mail query search ~",
      "zy-mail query search ~/.ssh/*",
      "zy-mail query search foo?",
      "zy-mail query search [a-z]",
      "zy-mail doctor --\\online",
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

    // --evidence-session escalates attachment text & pipeline evidence-read to L3.
    const attEvidence = parseAndClassifyZyMailCommand("zy-mail attachment text --id 1 --run-id run_1 --evidence-session ref_1");
    assert.equal(attEvidence.ok, true);
    assert.equal(attEvidence.level, "L3");
    assert.equal(attEvidence.matchedFlag, "--evidence-session");

    const pipeEvidence = parseAndClassifyZyMailCommand("zy-mail pipeline evidence-read --evidence-session=ref_1");
    assert.equal(pipeEvidence.ok, true);
    assert.equal(pipeEvidence.level, "L3");
    assert.equal(pipeEvidence.matchedFlag, "--evidence-session");
  });

  it("strips whitelisted leading global flags and rejects unknown leading options, --, and unauthorized executable paths", () => {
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
      "./zy-mail help",
      ".\\zy-mail.cmd help",
      "/tmp/zy-mail help",
      "/usr/local/bin/zy-mail --json draft prepare --input req.json",
    ]) {
      const res = parseAndClassifyZyMailCommand(bad);
      assert.equal(res.ok, false, `Expected default-deny for: ${bad}`);
      assert.equal(res.level, "L3", `Expected L3 for: ${bad}`);
    }

    // Bare executable forms pass by default.
    assert.equal(isZyMailExecutableToken("zy-mail"), true);
    assert.equal(isZyMailExecutableToken("zy-mail.cmd"), true);
    assert.equal(isZyMailExecutableToken("zy-mail.js"), true);
    assert.equal(parseAndClassifyZyMailCommand("zy-mail --json draft prepare --input req.json").level, "L2");
    assert.equal(parseAndClassifyZyMailCommand(["zy-mail.cmd", "--agent-json", "todo", "complete", "3"]).scopeKey, "zy-mail:todo:done");

    // Path-qualified executable tokens are rejected by default even in argv arrays.
    for (const badArgv of [
      ["./zy-mail", "help"],
      [".\\zy-mail.cmd", "help"],
      ["/tmp/zy-mail", "help"],
      ["/usr/local/bin/zy-mail", "--json", "draft", "prepare", "--input", "req.json"],
      ["C:\\Users\\a\\zy-mail.cmd", "--agent-json", "todo", "complete", "3"],
      ["/opt/zy/bin/zy-mail.js", "mail", "context", "--email", "1"],
    ]) {
      const res = parseAndClassifyZyMailCommand(badArgv);
      assert.equal(res.ok, false, `Expected default-deny for argv: ${badArgv.join(" ")}`);
      assert.equal(res.level, "L3");
      assert.equal(res.reason, "not_zymail_command");
    }

    // Explicit allowedExecutablePaths match passes (strictly exact normalized match + valid basename).
    assert.equal(
      parseAndClassifyZyMailCommand(
        "/usr/local/bin/zy-mail --json draft prepare --input req.json",
        { allowedExecutablePaths: ["/usr/local/bin/zy-mail"] },
      ).level,
      "L2",
    );
    assert.equal(
      parseAndClassifyZyMailCommand(
        ["C:\\Users\\a\\zy-mail.cmd", "--agent-json", "todo", "complete", "3"],
        { allowedExecutablePaths: ["c:\\users\\a\\zy-mail.cmd"], platform: "win32" },
      ).scopeKey,
      "zy-mail:todo:done",
    );
    assert.equal(
      parseAndClassifyZyMailCommand(
        ["/opt/zy/bin/zy-mail.js", "mail", "context", "--email", "1"],
        { allowedExecutablePaths: new Set(["/opt/zy/bin/zy-mail.js"]) },
      ).level,
      "L1",
    );
    // Relative path, .. traversal, and non-zymail basename stay rejected even if listed.
    assert.equal(isZyMailExecutableToken("./zy-mail", { allowedExecutablePaths: ["./zy-mail"] }), false);
    assert.equal(isZyMailExecutableToken("/usr/local/bin/../bin/zy-mail", { allowedExecutablePaths: ["/usr/local/bin/zy-mail"] }), false);
    assert.equal(isZyMailExecutableToken("/usr/local/bin/sh", { allowedExecutablePaths: ["/usr/local/bin/sh"] }), false);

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
    trySymlinkFile(outsideFile, escapingLink);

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
    writeMockNodeInlineLauncher(
      fakeBinDir,
      "lark-cli",
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(canaryPath)}, "invoked:" + process.argv.slice(2).join(" ") + "\\n");\nprocess.exit(0);\n`,
    );

    const handoffEnv = {
      ...env,
      PATH: `${fakeBinDir}${delimiter}${env.PATH || ""}`,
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

  it("enforces spam isolation in todo list/unclosed/done/skip/close-replied (agent-json & human CLI) and action-item-store", () => {
    const { db, env } = ctx;
    // Normal email 50 + replied outbound 51
    insertEmail(db, { id: 50, threadId: "th_todo_ok", subject: "Normal task mail", direction: "inbound" });
    insertEmail(db, { id: 51, threadId: "th_todo_ok", subject: "Re: Normal task mail", direction: "outbound", date: "2026-12-20T12:00:00+08:00" });
    insertTriage(db, { emailId: 50, state: "handled" });
    // Spam email 52 (via classification) + spam email 53 (via triage)
    insertEmail(db, { id: 52, threadId: "th_todo_spam", subject: "Spam task mail", direction: "inbound" });
    insertClassification(db, { emailId: 52, level: "P2", intent: "spam" });
    insertEmail(db, { id: 53, threadId: "th_todo_spam2", subject: "Triage spam task mail", direction: "inbound" });
    insertTriage(db, { emailId: 53, state: "spam" });

    insertActionItem(db, { id: 501, emailId: 50, description: "Visible normal task" });
    insertActionItem(db, { id: 502, emailId: 52, description: "Hidden spam task classified" });
    insertActionItem(db, { id: 503, emailId: 53, description: "Hidden spam task triaged" });

    // Direct store checks under desktop-agent-handoff vs human
    withCallerEnv(undefined, () => {
      assert.deepEqual(listActionItems(db, { status: "pending" }).map((r) => r.id), [501, 502, 503]);
      assert.equal(readActionItem(db, 502).id, 502);
    });
    withCallerEnv("desktop-agent-handoff", () => {
      assert.deepEqual(listActionItems(db, { status: "pending" }).map((r) => r.id), [501]);
      assert.throws(() => readActionItem(db, 502), (err) => err.code === "SPAM_BLOCKED" && err.status === 403);
      assert.throws(() => readActionItem(db, 503), (err) => err.code === "SPAM_BLOCKED" && err.status === 403);
      const cand = dailyActionCandidates(db, {
        briefing: { emails: [{ db_id: 50, thread_id: "th_todo_ok" }, { db_id: 52, thread_id: "th_todo_spam" }] },
        principal: { scopes: ["personal"], capabilities: ["knowledge_read"] },
        query: "task",
      });
      assert.deepEqual(cand.items.map((r) => r.action_id), [501]);
    });

    const handoffEnv = { ...env, ZYMAIL_CALLER: "desktop-agent-handoff" };

    // --agent-json todo list & unclosed hide spam tasks
    const listAgent = runNodeScript(SCRIPT_TODO_MANAGER, ["list", "--agent-json"], handoffEnv);
    assert.equal(listAgent.status, 0, listAgent.stderr);
    assert.deepEqual(JSON.parse(listAgent.stdout).data.items.map((i) => i.action_id), [501]);

    const unclosedAgent = runNodeScript(SCRIPT_TODO_MANAGER, ["unclosed", "--agent-json"], handoffEnv);
    assert.equal(unclosedAgent.status, 0, unclosedAgent.stderr);
    assert.deepEqual(JSON.parse(unclosedAgent.stdout).data.items.map((i) => i.action_id), [501]);

    // Human mode todo list & unclosed hide spam tasks (and open read-only)
    const listHuman = runNodeScript(SCRIPT_TODO_MANAGER, ["list"], handoffEnv);
    assert.equal(listHuman.status, 0, listHuman.stderr);
    assert.match(listHuman.stdout, /Visible normal task/);
    assert.doesNotMatch(listHuman.stdout, /Hidden spam task/);

    const unclosedHuman = runNodeScript(SCRIPT_TODO_MANAGER, ["unclosed"], handoffEnv);
    assert.equal(unclosedHuman.status, 0, unclosedHuman.stderr);
    assert.match(unclosedHuman.stdout, /Visible normal task/);
    assert.doesNotMatch(unclosedHuman.stdout, /Hidden spam task/);

    // --agent-json todo done / skip / close-replied fail closed with SPAM_BLOCKED
    const doneSpamAgent = runNodeScript(SCRIPT_TODO_MANAGER, ["done", "502", "--agent-json"], handoffEnv);
    assert.equal(doneSpamAgent.status, 1);
    assert.equal(JSON.parse(doneSpamAgent.stdout).code, "SPAM_BLOCKED");

    const skipSpamAgent = runNodeScript(SCRIPT_TODO_MANAGER, ["skip", "503", "--agent-json"], handoffEnv);
    assert.equal(skipSpamAgent.status, 1);
    assert.equal(JSON.parse(skipSpamAgent.stdout).code, "SPAM_BLOCKED");

    const closeRepliedSpamAgent = runNodeScript(SCRIPT_TODO_MANAGER, ["close-replied", "52", "--done", "--agent-json"], handoffEnv);
    assert.equal(closeRepliedSpamAgent.status, 1);
    assert.equal(JSON.parse(closeRepliedSpamAgent.stdout).code, "SPAM_BLOCKED");

    // Human mode todo done / skip / close-replied fail closed with SPAM_BLOCKED
    const doneSpamHuman = runNodeScript(SCRIPT_TODO_MANAGER, ["done", "502"], handoffEnv);
    assert.equal(doneSpamHuman.status, 1);
    assert.match(doneSpamHuman.stderr, /SPAM_BLOCKED/);

    const closeRepliedSpamHuman = runNodeScript(SCRIPT_TODO_MANAGER, ["close-replied", "53", "--skip"], handoffEnv);
    assert.equal(closeRepliedSpamHuman.status, 1);
    assert.match(closeRepliedSpamHuman.stderr, /SPAM_BLOCKED/);

    // Verify spam tasks remain pending in DB
    const spamStatuses = db.prepare("SELECT id, status FROM action_items WHERE id IN (502, 503) ORDER BY id").all();
    assert.deepEqual(spamStatuses.map((r) => r.status), ["pending", "pending"]);
  });

  it("enforces spam isolation in situations, contexts (topics), contacts (with cache isolation), thread-subject-advisory, and daily-analysis-read", () => {
    const { db, caseRoot } = ctx;
    // Normal email 60 (clean thread)
    insertEmail(db, {
      id: 60,
      apiMid: "mid_60",
      threadId: "th_sit_clean",
      subject: "Clean Budget Plan",
      fromAddr: "clean.contact@example.com",
      fromName: "Clean Contact",
      toAddr: "me@example.com, Clean Peer <clean.peer@example.com>",
    });
    // Spam email 61 (standalone)
    insertEmail(db, {
      id: 61,
      apiMid: "mid_61",
      threadId: "th_sit_spam",
      subject: "Secret Spam Promo",
      fromAddr: "spammer.unique@example.com",
      fromName: "Spammy Sender",
      toAddr: "me@example.com, Spam Victim <spam.victim@example.com>",
    });
    insertTriage(db, { emailId: 61, state: "spam" });
    // Mixed thread: 62 (normal) + 63 (spam)
    insertEmail(db, { id: 62, apiMid: "mid_62", threadId: "th_sit_mixed", subject: "Mixed Clean" });
    insertEmail(db, { id: 63, apiMid: "mid_63", threadId: "th_sit_mixed", subject: "Mixed Spam" });
    insertClassification(db, { emailId: 63, level: "P2", intent: "spam" });

    // 1. situation show & topic show
    const audit = { record: () => ({ event_id: newPublicId("ae") }) };
    const sitSvc = createSituationService({ db, audit });
    const ctxSvc = createContextService({ db, audit });

    const createdSit = withCallerEnv(undefined, () => sitSvc.create({
      request_id: "req_sit_spam_test_01",
      actor: "tester",
      title: "Budget review",
      email_ids: [60, 61],
      thread_ids: ["th_sit_clean", "th_sit_spam", "th_sit_mixed"],
    }));
    const createdCtx = withCallerEnv(undefined, () => ctxSvc.create({
      request_id: "req_ctx_spam_test_01",
      actor: "tester",
      kind: "topic",
      title: "Budget topic",
    }));
    withCallerEnv(undefined, () => ctxSvc.link({
      context_id: createdCtx.context.context_id,
      request_id: "req_ctx_link_spam_01",
      actor: "tester",
      expected_version: 1,
      target: { type: "situation", id: createdSit.situation.situation_id },
    }));

    // Human mode sees all links
    withCallerEnv(undefined, () => {
      const sitHuman = sitSvc.get(createdSit.situation.situation_id);
      assert.deepEqual(sitHuman.links.email_ids, [60, 61]);
      assert.deepEqual(sitHuman.links.thread_ids, ["th_sit_clean", "th_sit_mixed", "th_sit_spam"]);

      const ctxHuman = ctxSvc.get({ context_id: createdCtx.context.context_id });
      assert.deepEqual(ctxHuman.derived_mail_thread_evidence.email_ids, [60, 61]);
      assert.equal(ctxHuman.derived_mail_thread_evidence.email_count, 2);
      assert.equal(ctxHuman.derived_mail_thread_evidence.thread_count, 3);
    });

    // Agent handoff mode excludes spam email and spam-contaminated threads from both lists and counts
    withCallerEnv("desktop-agent-handoff", () => {
      const sitAgent = sitSvc.get(createdSit.situation.situation_id);
      assert.deepEqual(sitAgent.links.email_ids, [60]);
      assert.deepEqual(sitAgent.links.thread_ids, ["th_sit_clean"]);

      const ctxAgent = ctxSvc.get({ context_id: createdCtx.context.context_id });
      assert.deepEqual(ctxAgent.derived_mail_thread_evidence.email_ids, [60]);
      assert.deepEqual(ctxAgent.derived_mail_thread_evidence.thread_ids, ["th_sit_clean"]);
      assert.equal(ctxAgent.derived_mail_thread_evidence.email_count, 1);
      assert.equal(ctxAgent.derived_mail_thread_evidence.thread_count, 1);
    });

    // 2. query contacts (contact-directory-store cache isolation between human & agent)
    withCallerEnv(undefined, () => {
      const humanSpamSender = resolveContactQuery({ db, query: "spammer.unique" });
      assert.equal(humanSpamSender.contacts.some((c) => c.email === "spammer.unique@example.com"), true);
    });
    withCallerEnv("desktop-agent-handoff", () => {
      const agentSpamSender = resolveContactQuery({ db, query: "spammer.unique" });
      assert.equal(agentSpamSender.contacts.some((c) => c.email === "spammer.unique@example.com"), false);
      const agentSpamRecipient = resolveContactQuery({ db, query: "spam.victim" });
      assert.equal(agentSpamRecipient.contacts.some((c) => c.email === "spam.victim@example.com"), false);
      const agentCleanSender = resolveContactQuery({ db, query: "clean.contact" });
      assert.equal(agentCleanSender.contacts.some((c) => c.email === "clean.contact@example.com"), true);
    });

    // 3. thread-subject-advisory lookupTargetSubject
    withCallerEnv(undefined, () => {
      assert.equal(lookupTargetSubject(db, "mid_61"), "Secret Spam Promo");
    });
    withCallerEnv("desktop-agent-handoff", () => {
      assert.equal(lookupTargetSubject(db, "mid_60"), "Clean Budget Plan");
      assert.equal(lookupTargetSubject(db, "mid_61"), null);
    });

    // 4. pipeline analysis-read (real daily run -> mark email 61 spam -> verify CLI analysis-read filters spam under agent handoff)
    const reportDate = "2026-12-20";
    // Start with email 61 NOT spam so `daily` includes both 60 and 61 in the committed run.
    db.prepare("DELETE FROM email_triage WHERE email_id = 61").run();
    writeFileSync(join(ctx.zymailHome, "config.toml"), '[user]\nemail = "me@example.com"\n[hindsight]\nmode = "off"\n');
    const dailyRunRes = runNodeScript(
      BIN_ZYMAIL,
      ["daily", reportDate, "--agent-json"],
      { ...ctx.env, ZYMAIL_TEST_NOW: `${reportDate}T18:00:00+08:00` },
    );
    assert.equal(dailyRunRes.status, 0, dailyRunRes.stderr || dailyRunRes.stdout);
    const dailyRunId = JSON.parse(dailyRunRes.stdout).data.run_id;
    assert.ok(dailyRunId);

    // Now mark email 61 as spam AFTER the daily snapshot was committed.
    insertTriage(db, { emailId: 61, state: "spam" });

    // Human mode still sees email 61 in the committed run.
    const analysisHuman = runNodeScript(
      SCRIPT_PIPELINE_CONTROL,
      ["analysis-read", "--input", "-", "--agent-json"],
      ctx.env,
      {
        input: JSON.stringify({
          run_id: dailyRunId,
          report_date: reportDate,
          section: "content",
          max_bytes: 32768,
        }),
      },
    );
    assert.equal(analysisHuman.status, 0, analysisHuman.stderr || analysisHuman.stdout);
    const humanEnv = JSON.parse(analysisHuman.stdout);
    assert.equal(humanEnv.code, "PIPELINE_ANALYSIS_INPUT_READY");
    const humanText = humanEnv.data.fragments.map((f) => f.json).join("\n");
    assert.match(humanText, /Clean Budget Plan/);
    assert.match(humanText, /Secret Spam Promo/);

    // Agent handoff mode filters out spam email 61 (and spam email 63) from the committed run.
    const analysisAgent = runNodeScript(
      SCRIPT_PIPELINE_CONTROL,
      ["analysis-read", "--input", "-", "--agent-json"],
      { ...ctx.env, ZYMAIL_CALLER: "desktop-agent-handoff" },
      {
        input: JSON.stringify({
          run_id: dailyRunId,
          report_date: reportDate,
          section: "content",
          max_bytes: 32768,
        }),
      },
    );
    assert.equal(analysisAgent.status, 0, analysisAgent.stderr || analysisAgent.stdout);
    const agentEnv = JSON.parse(analysisAgent.stdout);
    assert.equal(agentEnv.code, "PIPELINE_ANALYSIS_INPUT_READY");
    const agentText = agentEnv.data.fragments.map((f) => f.json).join("\n");
    assert.match(agentText, /Clean Budget Plan/);
    assert.doesNotMatch(agentText, /Secret Spam Promo/);
    assert.doesNotMatch(agentText, /Mixed Spam/);
  });

  it("enforces path boundary on template render & draft prepare-template, --evidence-session blocking, SPAM_BLOCKED in drafts.js, and shared artifact recorder", () => {
    const { db, zymailHome, caseRoot, attachmentRoot, env } = ctx;
    const handoffEnv = { ...env, ZYMAIL_CALLER: "desktop-agent-handoff" };

    // Workspace cwd separate from outside dir and ZYMAIL_HOME
    const workDir = join(caseRoot, "workspace");
    const outsideDir = join(caseRoot, "outside");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const insideMd = join(workDir, "body.md");
    const outsideMd = join(outsideDir, "secret.md");
    const zymailMd = join(zymailHome, "inside-home.md");
    const symlinkMd = join(workDir, "link-body.md");
    writeFileSync(insideMd, "# Hello\n\nValid body text.\n");
    writeFileSync(outsideMd, "# Secret\n\nOutside cwd.\n");
    writeFileSync(zymailMd, "# Home Secret\n\nInside ZYMAIL_HOME.\n");
    const hasSymlinkMd = trySymlinkFile(insideMd, symlinkMd);

    // 1. template render rejects --input outside cwd, symlink, and inside ZYMAIL_HOME
    const tplOutside = runNodeScript(
      SCRIPT_EMAIL_TEMPLATES,
      ["render", "professional-formal", "--input", outsideMd, "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(tplOutside.status, 1);
    assert.equal(JSON.parse(tplOutside.stdout).code, "TEMPLATE_PATH_FORBIDDEN");

    if (hasSymlinkMd) {
      const tplSymlink = runNodeScript(
        SCRIPT_EMAIL_TEMPLATES,
        ["render", "professional-formal", "--input", symlinkMd, "--agent-json"],
        handoffEnv,
        { cwd: workDir },
      );
      assert.equal(tplSymlink.status, 1);
      assert.match(JSON.parse(tplSymlink.stdout).code, /^TEMPLATE_(PATH_FORBIDDEN|INPUT_SYMLINK)$/);
    }

    // Even when cwd IS ZYMAIL_HOME, files inside ZYMAIL_HOME are rejected
    const tplInsideZymailHome = runNodeScript(
      SCRIPT_EMAIL_TEMPLATES,
      ["render", "professional-formal", "--input", zymailMd, "--agent-json"],
      handoffEnv,
      { cwd: zymailHome },
    );
    assert.equal(tplInsideZymailHome.status, 1);
    assert.equal(JSON.parse(tplInsideZymailHome.stdout).code, "TEMPLATE_PATH_FORBIDDEN");

    // --output outside cwd is rejected
    const outsideOut = join(outsideDir, "rendered.html");
    const tplOutOutside = runNodeScript(
      SCRIPT_EMAIL_TEMPLATES,
      ["render", "professional-formal", "--input", insideMd, "--output", outsideOut, "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(tplOutOutside.status, 1);
    assert.equal(JSON.parse(tplOutOutside.stdout).code, "TEMPLATE_PATH_FORBIDDEN");
    assert.equal(existsSync(outsideOut), false);

    // Valid --input and --output inside workDir succeed
    const insideOut = join(workDir, "rendered.html");
    const tplInsideOk = runNodeScript(
      SCRIPT_EMAIL_TEMPLATES,
      ["render", "professional-formal", "--input", insideMd, "--output", insideOut, "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(tplInsideOk.status, 0, tplInsideOk.stderr || tplInsideOk.stdout);
    assert.equal(JSON.parse(tplInsideOk.stdout).code, "TEMPLATE_RENDER_READY");
    assert.equal(existsSync(insideOut), true);

    // 2. draft prepare-template rejects --input outside cwd and inside ZYMAIL_HOME
    const draftOutside = runNodeScript(
      SCRIPT_DRAFTS,
      ["prepare-template", "professional-formal", "--input", outsideMd, "--to", "bob@example.com", "--subject", "Hi", "--actor", "tester", "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(draftOutside.status, 1);
    assert.equal(JSON.parse(draftOutside.stdout).code, "DRAFT_TEMPLATE_SOURCE_FORBIDDEN");

    const draftInsideZymail = runNodeScript(
      SCRIPT_DRAFTS,
      ["prepare-template", "professional-formal", "--input", zymailMd, "--to", "bob@example.com", "--subject", "Hi", "--actor", "tester", "--agent-json"],
      handoffEnv,
      { cwd: zymailHome },
    );
    assert.equal(draftInsideZymail.status, 1);
    assert.equal(JSON.parse(draftInsideZymail.stdout).code, "DRAFT_TEMPLATE_SOURCE_FORBIDDEN");

    // 3. --evidence-session rejected under desktop-agent-handoff in attachment-text and pipeline-control
    insertEmail(db, { id: 70, subject: "Normal att email", hasAttachment: 1 });
    mkdirSync(join(attachmentRoot, "2026"), { recursive: true });
    writeFileSync(join(attachmentRoot, "2026", "att70.txt"), "hello attachment");
    insertAttachment(db, { id: 700, emailId: 70, filename: "att70.txt", parsedPath: "2026/att70.txt" });

    const attEvRes = runNodeScript(
      SCRIPT_ATTACHMENT_REGISTER,
      ["text", "--id", "700", "--run-id", "run_1", "--evidence-session", "fake_session_ref", "--agent-json"],
      handoffEnv,
    );
    assert.equal(attEvRes.status, 1);
    assert.equal(JSON.parse(attEvRes.stdout).code, "EVIDENCE_SESSION_FORBIDDEN");

    const pipeEvRes = runNodeScript(
      SCRIPT_PIPELINE_CONTROL,
      ["evidence-read", "--input", "-", "--agent-json"],
      handoffEnv,
      {
        input: JSON.stringify({
          run_id: "run_1",
          message_id: "<msg-70@example.com>",
          evidence_session: "fake_session_ref",
        }),
      },
    );
    assert.equal(pipeEvRes.status, 1);
    assert.equal(JSON.parse(pipeEvRes.stdout).code, "EVIDENCE_SESSION_FORBIDDEN");

    // 4. drafts.js preserves SPAM_BLOCKED when attaching a spam email's attachment
    insertEmail(db, { id: 71, subject: "Spam att email", hasAttachment: 1 });
    insertTriage(db, { emailId: 71, state: "spam" });
    writeFileSync(join(attachmentRoot, "2026", "att71.txt"), "spam attachment");
    insertAttachment(db, { id: 701, emailId: 71, filename: "att71.txt", parsedPath: "2026/att71.txt" });

    const spamDraftReq = join(workDir, "spam-draft.json");
    writeFileSync(spamDraftReq, JSON.stringify({
      request_id: "req_spam_draft_test_01",
      actor: "tester",
      to: ["bob@example.com"],
      subject: "Forward spam attachment",
      html_body: "<p>test</p>",
      mode: "new",
      attachments: ["email_attachment:701"],
    }));
    const draftSpamRes = runNodeScript(
      SCRIPT_DRAFTS,
      ["create", "--input", spamDraftReq, "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(draftSpamRes.status, 1);
    const draftSpamEnv = JSON.parse(draftSpamRes.stdout);
    assert.equal(draftSpamEnv.code, "SPAM_BLOCKED");

    // 5. Shared recordAgentRunArtifact helper records draft & todo artifacts when run exists
    const runId = "ar_test_shared_helper_1";
    db.prepare(`
      INSERT INTO agent_runs (
        run_id, client_request_id, request_fingerprint, provider_id, transport,
        session_cwd_key, source_kind, status, created_at, updated_at
      ) VALUES (?, 'creq_shared_helper_1', 'fp_1', 'claude', 'acp', 'cwd_1', 'email', 'running', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')
    `).run(runId);

    const recDraft = recordAgentRunArtifact(db, { kind: "draft", ids: ["dr_test_1"] }, { env: { ZYMAIL_AGENT_RUN_ID: runId } });
    const recTodo = recordAgentRunArtifact(db, { kind: "todo", ids: [501, "bad", -1] }, { env: { ZYMAIL_AGENT_RUN_ID: runId } });
    assert.equal(recDraft, 1);
    assert.equal(recTodo, 1);
    const recordedRows = db.prepare(
      "SELECT artifact_kind, artifact_id FROM agent_run_artifacts WHERE run_id = ? ORDER BY artifact_kind, artifact_id",
    ).all(runId);
    assert.deepEqual(recordedRows.map((r) => ({ kind: r.artifact_kind, id: r.artifact_id })), [
      { kind: "draft", id: "dr_test_1" },
      { kind: "todo", id: "501" },
    ]);
  });
});

describe("Round 2 Batch A hardening regressions (R2-B03..R2-N01)", () => {
  let ctx;

  beforeEach(() => {
    ctx = createIsolatedAgentTestContext();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it("R2-B05 & R2-M08: elevates template:init, template:signature-create, and migration:* to L3", () => {
    for (const argv of [
      ["template", "init", "my-template"],
      ["template", "signature-create", "--input", "sig.html"],
      ["migration", "inspect"],
      ["migration", "status"],
      ["migration", "prepare"],
      ["migration", "refresh"],
      ["migration", "apply"],
    ]) {
      const res = classifyZyMailArgv(argv);
      assert.equal(res.ok, true);
      assert.equal(res.level, CLI_POLICY_LEVELS.L3, `Expected L3 for: ${argv.join(" ")}`);
    }
    assert.equal(classifyZyMailArgv(["template", "render", "professional-formal"]).level, CLI_POLICY_LEVELS.L2);
    assert.equal(classifyZyMailArgv(["template", "validate", "professional-formal"]).level, CLI_POLICY_LEVELS.L1);
  });

  it("R2-B07 & R2-M09: enforces lexical-state shell tokenizer (POSIX single-quote literals, win32 strictness), array-branch checks, and Windows .cmd quote safety", () => {
    // POSIX single quotes allow literal &, %, !, ;, |, $, etc.
    for (const [cmd, expectedKeyword] of [
      ["zy-mail query search --keyword 'R&D'", "R&D"],
      ["zy-mail query search --keyword 'Q3 15%'", "Q3 15%"],
      ["zy-mail query search --keyword '已确认!'", "已确认!"],
    ]) {
      const lexed = tokenizeShellCommand(cmd, { platform: "darwin" });
      assert.equal(lexed.ok, true, `Expected POSIX single-quoted command to succeed: ${cmd}`);
      assert.equal(lexed.tokens.at(-1), expectedKeyword);
      const parsed = parseAndClassifyZyMailCommand(cmd, { platform: "darwin" });
      assert.equal(parsed.ok, true);
      assert.equal(parsed.level, "L1");
      assert.equal(hasShellMetacharacters(cmd, { platform: "darwin" }), false);
    }

    // POSIX double quotes still reject $, `, !, %
    for (const badDoubleQuote of [
      "zy-mail query search --keyword \"$HOME\"",
      "zy-mail query search --keyword \"`whoami`\"",
      "zy-mail query search --keyword \"15%\"",
      "zy-mail query search --keyword \"hi!\"",
    ]) {
      assert.equal(tokenizeShellCommand(badDoubleQuote, { platform: "darwin" }).ok, false, badDoubleQuote);
      assert.equal(parseAndClassifyZyMailCommand(badDoubleQuote, { platform: "darwin" }).level, "L3");
    }

    // Unquoted parens/braces/caret are rejected everywhere
    for (const badUnquoted of [
      "zy-mail query search (foo)",
      "zy-mail query search {a,b}",
      "zy-mail query search foo^bar",
    ]) {
      assert.equal(tokenizeShellCommand(badUnquoted, { platform: "darwin" }).ok, false, badUnquoted);
      assert.equal(parseAndClassifyZyMailCommand(badUnquoted, { platform: "darwin" }).level, "L3");
    }

    // Windows treats single quotes as non-quoting so metacharacters inside '...' remain rejected
    for (const winBad of [
      "zy-mail query search --keyword 'R&D'",
      "zy-mail query search --keyword 'Q3 15%'",
      "zy-mail query search --keyword '已确认!'",
    ]) {
      assert.equal(tokenizeShellCommand(winBad, { platform: "win32" }).ok, false, `Expected win32 rejection: ${winBad}`);
      assert.equal(parseAndClassifyZyMailCommand(winBad, { platform: "win32" }).level, "L3");
    }

    // Array branch: POSIX allows literal &/%/! while win32 / .cmd rejects metachars & quotes
    const posixArr = parseAndClassifyZyMailCommand(["zy-mail", "query", "search", "--keyword", "R&D 15%!"], { platform: "darwin" });
    assert.equal(posixArr.ok, true);
    assert.equal(posixArr.level, "L1");

    for (const winInj of [
      ["zy-mail", "query", "search", "--keyword", "a&whoami"],
      ["zy-mail", "query", "search", "--keyword", "%TEMP%"],
      ["zy-mail", "query", "search", "--keyword", "!VAR!"],
      ["zy-mail", "query", "search", "--keyword", "a\" & id"],
      ["zy-mail", "query", "search", "--keyword", "a|calc"],
      ["zy-mail", "query", "search", "--keyword", "a^b"],
    ]) {
      const resWin = parseAndClassifyZyMailCommand(winInj, { platform: "win32" });
      assert.equal(resWin.ok, false, `Expected win32 array rejection for ${winInj.join(" ")}`);
      assert.equal(resWin.level, "L3");
    }
    // `.cmd` executable triggers win32 array metachar check even on POSIX
    const cmdArrInj = parseAndClassifyZyMailCommand(["zy-mail.cmd", "query", "search", "--keyword", "a&id"], { platform: "darwin" });
    assert.equal(cmdArrInj.ok, false);
    assert.equal(cmdArrInj.level, "L3");

    // R2-M09: quoteWindowsCmdInvocation rejects ", %, !, \r, \n, \0
    assert.equal(
      quoteWindowsCmdInvocation("C:\\Users\\R&D\\Tool\\agent.cmd", ["--msg", "a & b"]),
      "\"\"C:\\Users\\R&D\\Tool\\agent.cmd\" \"--msg\" \"a & b\"\"",
    );
    for (const badArg of ["foo\"bar", "%PATH%", "!BANG!", "line1\nline2", "line1\rline2", "null\0byte"]) {
      assert.throws(
        () => quoteWindowsCmdInvocation("C:\\Tool\\agent.cmd", [badArg]),
        (err) => err.code === "INVALID_AGENT_REQUEST",
        `Expected quoteWindowsCmdInvocation to reject ${JSON.stringify(badArg)}`,
      );
    }
  });

  it("R2-B03 & R2-B05: propagates ZYMAIL_AGENT_WORKSPACE_CWD / ZYMAIL_CALLER_CWD through bin/zy-mail.js and confines template validate/render/signature-create", () => {
    const { zymailHome, caseRoot, env } = ctx;
    const workDir = join(caseRoot, "agent-ws");
    const outsideDir = join(caseRoot, "outside-ws");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // buildAgentChildEnv sets / deletes ZYMAIL_AGENT_WORKSPACE_CWD
    const envWithCwd = buildAgentChildEnv({ baseEnv: {}, zymailHome, sessionCwd: workDir });
    assert.equal(envWithCwd.ZYMAIL_AGENT_WORKSPACE_CWD, resolve(workDir));
    const envWithoutCwd = buildAgentChildEnv({
      baseEnv: { ZYMAIL_AGENT_WORKSPACE_CWD: workDir },
      zymailHome,
      sessionCwd: null,
    });
    assert.equal(envWithoutCwd.ZYMAIL_AGENT_WORKSPACE_CWD, undefined);

    // ensureManagedCliShimDir returns { shimDir, shimPath, cliEntryPath }
    const shim = ensureManagedCliShimDir({ tmpRoot: join(caseRoot, "shim-tmp") });
    assert.ok(shim.shimDir && shim.shimPath && shim.cliEntryPath);

    const insideMd = join(workDir, "note.md");
    const outsideMd = join(outsideDir, "secret.md");
    const insideDraftJson = join(workDir, "validate-req.json");
    const outsideDraftJson = join(outsideDir, "outside-validate.json");
    const outsideSigHtml = join(outsideDir, "sig.html");
    writeFileSync(insideMd, "# Update\n\nInside workspace.\n");
    writeFileSync(outsideMd, "# Secret\n\nOutside workspace.\n");
    writeFileSync(insideDraftJson, JSON.stringify({ to: ["bob@example.com"], subject: "Hello", html: "<p>Hello</p>" }));
    writeFileSync(outsideDraftJson, JSON.stringify({ to: ["bob@example.com"], subject: "Secret", html: "<p>Secret</p>" }));
    writeFileSync(outsideSigHtml, "<p>Signature</p>");

    const handoffEnv = {
      ...env,
      ZYMAIL_CALLER: "desktop-agent-handoff",
      ZYMAIL_AGENT_TRANSPORT: "acp",
      ZYMAIL_AGENT_WORKSPACE_CWD: workDir,
    };

    // Through bin/zy-mail.js (script-runner.js spawns child with cwd: PKG_ROOT):
    // 1. Inside-workspace relative path succeeds!
    const renderOk = runNodeScript(
      BIN_ZYMAIL,
      ["template", "render", "professional-formal", "--input", "note.md", "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(renderOk.status, 0, renderOk.stderr || renderOk.stdout);
    const renderedEnvelope = JSON.parse(renderOk.stdout);
    assert.equal(renderedEnvelope.code, "TEMPLATE_RENDER_READY");
    writeFileSync(insideDraftJson, JSON.stringify({
      to: ["bob@example.com"],
      subject: "Hello",
      html: renderedEnvelope.data.html,
    }));

    // 2. Attempting to read PKG_ROOT/package.json via bin/zy-mail.js is REJECTED (workspace root != PKG_ROOT)
    const renderPkgRoot = runNodeScript(
      BIN_ZYMAIL,
      ["template", "render", "professional-formal", "--input", join(REPO_ROOT, "package.json"), "--format", "text", "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(renderPkgRoot.status, 1);
    assert.equal(JSON.parse(renderPkgRoot.stdout).code, "TEMPLATE_PATH_FORBIDDEN");

    // 3. Even without ZYMAIL_AGENT_WORKSPACE_CWD, ZYMAIL_CALLER_CWD propagates through script-runner.js
    const handoffCallerOnlyEnv = { ...env, ZYMAIL_CALLER: "desktop-agent-handoff", ZYMAIL_AGENT_TRANSPORT: "acp" };
    const renderCallerCwdOk = runNodeScript(
      BIN_ZYMAIL,
      ["template", "render", "professional-formal", "--input", "note.md", "--agent-json"],
      handoffCallerOnlyEnv,
      { cwd: workDir },
    );
    assert.equal(renderCallerCwdOk.status, 0, renderCallerCwdOk.stderr || renderCallerCwdOk.stdout);

    // 4. R2-B05: template validate --input rejects outside workspace (via bin/zy-mail.js in-process path AND direct script)
    const validateOutside = runNodeScript(
      BIN_ZYMAIL,
      ["template", "validate", "professional-formal", "--input", outsideDraftJson, "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(validateOutside.status, 1);
    assert.equal(JSON.parse(validateOutside.stdout).code, "TEMPLATE_PATH_FORBIDDEN");

    const validateInside = runNodeScript(
      BIN_ZYMAIL,
      ["template", "validate", "professional-formal", "--input", insideDraftJson, "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(validateInside.status, 0, validateInside.stderr || validateInside.stdout);

    // 5. R2-B05: template signature-create --input rejects outside workspace when called directly
    const sigOutside = runNodeScript(
      SCRIPT_EMAIL_TEMPLATES,
      ["signature-create", "--input", outsideSigHtml, "--agent-json"],
      handoffEnv,
      { cwd: workDir },
    );
    assert.equal(sigOutside.status, 1);
    assert.equal(JSON.parse(sigOutside.stdout).code, "TEMPLATE_PATH_FORBIDDEN");

    // And bin/zy-mail.js blocks template init & template signature-create at CLI policy gate (L3)
    const initBlocked = runNodeScript(BIN_ZYMAIL, ["template", "init", "x", "--agent-json"], handoffEnv, { cwd: workDir });
    assert.equal(initBlocked.status, 1);
    assert.equal(JSON.parse(initBlocked.stdout).code, "AGENT_CLI_POLICY_BLOCKED");
    const sigBlocked = runNodeScript(BIN_ZYMAIL, ["template", "signature-create", "--input", outsideSigHtml, "--agent-json"], handoffEnv, { cwd: workDir });
    assert.equal(sigBlocked.status, 1);
    assert.equal(JSON.parse(sigBlocked.stdout).code, "AGENT_CLI_POLICY_BLOCKED");
  });

  it("R2-B06, R2-M02, R2-N01: validates PermissionPolicy args/arguments/cwd, expanded path & patch keys, allowedExecutablePaths, ..notes.md, and hasExited(!pid)", async () => {
    const { db, caseRoot, attachmentRoot } = ctx;
    const sessionCwd = join(caseRoot, "perm-ws");
    const subDir = join(sessionCwd, "sub");
    const outsideDir = join(caseRoot, "perm-out");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const symlinkSub = join(sessionCwd, "sym-sub");
    symlinkDirCrossPlatform(outsideDir, symlinkSub);
    writeFileSync(join(sessionCwd, "..notes.md"), "dotdot file inside cwd");
    writeFileSync(join(outsideDir, "secret.txt"), "outside");

    // 1. args / arguments support
    const cmdWithArgs = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail", args: ["draft", "create", "--input", "req.json"] } },
      sessionCwd,
      attachmentRoot,
      db,
    });
    assert.equal(cmdWithArgs.level, "L2");
    assert.equal(cmdWithArgs.scopeKey, "zy-mail:draft:create");

    const cmdWithArguments = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail", arguments: ["query", "stats"] } },
      sessionCwd,
      attachmentRoot,
      db,
    });
    assert.equal(cmdWithArguments.level, "L1");
    assert.equal(cmdWithArguments.scopeKey, "zy-mail:query:stats");

    // Disagreement / invalid args fail closed to L3
    for (const badRawInput of [
      { command: "zy-mail", args: "not-an-array" },
      { command: "zy-mail", args: ["query", 123] },
      { command: "zy-mail", args: ["query", "stats"], arguments: ["draft", "send", "dr_1"] },
      { command: "zy-mail", args: ["query", "stats"], argv: ["zy-mail", "draft", "send", "dr_1"] },
      { args: ["query", "stats"] },
    ]) {
      const res = classifyToolCallPermission({
        toolCall: { kind: "execute", rawInput: badRawInput },
        sessionCwd,
        attachmentRoot,
        db,
      });
      assert.equal(res.level, "L3", `Expected L3 for ${JSON.stringify(badRawInput)}`);
    }

    // 2. cwd / workdir / workingDirectory confinement
    assert.equal(
      classifyToolCallPermission({
        toolCall: { kind: "execute", rawInput: { command: "zy-mail", args: ["query", "stats"], cwd: subDir } },
        sessionCwd,
        attachmentRoot,
        db,
      }).level,
      "L1",
    );
    for (const badCwdInput of [
      { command: "zy-mail", args: ["query", "stats"], cwd: outsideDir },
      { command: "zy-mail", args: ["query", "stats"], workdir: symlinkSub },
      { command: "zy-mail", args: ["query", "stats"], workingDirectory: join(sessionCwd, "nonexistent-dir") },
      { command: "zy-mail", args: ["query", "stats"], cwd: 42 },
    ]) {
      const res = classifyToolCallPermission({
        toolCall: { kind: "execute", rawInput: badCwdInput },
        sessionCwd,
        attachmentRoot,
        db,
      });
      assert.equal(res.level, "L3", `Expected L3 for bad cwd ${JSON.stringify(badCwdInput)}`);
    }

    // 3. Expanded path keys + file:// URI + patch/diff parsing
    assert.equal(
      classifyToolCallPermission({
        toolCall: { kind: "write", rawInput: { target_path: join(sessionCwd, "ok.txt") } },
        sessionCwd,
        attachmentRoot,
        db,
      }).level,
      "L2",
    );
    for (const escapingRaw of [
      { target_path: join(outsideDir, "a.txt") },
      { dest: join(outsideDir, "a.txt") },
      { destination_path: join(outsideDir, "a.txt") },
      { output: join(outsideDir, "a.txt") },
      { output_path: join(outsideDir, "a.txt") },
      { file: join(outsideDir, "a.txt") },
      { filename: join(outsideDir, "a.txt") },
      { uri: pathToFileURL(join(outsideDir, "a.txt")).href },
      { files: [{ path: join(sessionCwd, "ok.txt") }, { file: join(outsideDir, "bad.txt") }] },
      { edits: [{ target: join(outsideDir, "bad.txt") }] },
      { changes: [{ destination_path: join(outsideDir, "bad.txt") }] },
      { patch: "--- a/../../outside.txt\n+++ b/../../outside.txt\n@@ -1 +1 @@\n-a\n+b\n" },
      { diff: "unparseable binary patch blob without headers" },
    ]) {
      const res = classifyToolCallPermission({
        toolCall: { kind: "edit", rawInput: escapingRaw },
        sessionCwd,
        attachmentRoot,
        db,
      });
      assert.equal(res.level, "L3", `Expected L3 for escaping edit input ${JSON.stringify(escapingRaw)}`);
    }

    // Valid static patch inside sessionCwd is L2
    const validPatchRes = classifyToolCallPermission({
      toolCall: {
        kind: "edit",
        rawInput: { patch: "--- a/sub/ok.txt\n+++ b/sub/ok.txt\n@@ -1 +1 @@\n-old\n+new\n" },
      },
      sessionCwd,
      attachmentRoot,
      db,
    });
    assert.equal(validPatchRes.level, "L2");
    assert.equal(validPatchRes.scopeKey, "cwd:write");

    // 4. R2-N01: ..notes.md strictly inside cwd is allowed (not misclassified as parent escape)
    assert.equal(isPathInsideOrEqual(join(sessionCwd, "..notes.md"), sessionCwd), true);
    assert.equal(isPathInsideOrEqual(join(sessionCwd, ".."), sessionCwd), false);
    assert.equal(
      classifyToolCallPermission({
        toolCall: { kind: "write", rawInput: { path: "..notes.md" } },
        sessionCwd,
        attachmentRoot,
        db,
      }).level,
      "L2",
    );

    // 5. R2-N01: terminateProcessTree returns cleanly when child has no pid (hasExited(!child.pid))
    await terminateProcessTree({ pid: undefined, exitCode: null, signalCode: null, kill: () => { throw new Error("should not kill"); } });

    // 6. R2-M02: allowedExecutablePaths flows through classifyToolCallPermission & TurnPermissionController
    const shimDir = join(caseRoot, "managed-shim");
    mkdirSync(shimDir, { recursive: true });
    const shimPath = process.platform === "win32"
      ? join(shimDir, "zy-mail.cmd")
      : join(shimDir, "zy-mail");
    if (process.platform === "win32") {
      writeFileSync(shimPath, "@echo off\r\nexit /b 0\r\n");
    } else {
      writeFileSync(shimPath, "#!/bin/sh\nexit 0\n");
      chmodSync(shimPath, 0o755);
    }

    const allowedExecRes = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: `"${shimPath}" query stats` } },
      sessionCwd,
      attachmentRoot,
      db,
      allowedExecutablePaths: [shimPath],
    });
    assert.equal(allowedExecRes.level, "L1");

    const ctrl = new TurnPermissionController({
      runId: "ar_exec_test",
      turnIndex: 1,
      sessionCwd,
      attachmentRoot,
      db,
      allowedExecutablePaths: [shimPath],
    });
    const permOutcome = await ctrl.handlePermissionRequest({
      toolCall: { kind: "execute", rawInput: { command: shimPath, args: ["query", "stats"] } },
      options: [
        { optionId: "allow_1", kind: "allow_once" },
        { optionId: "reject_1", kind: "reject_once" },
      ],
    });
    assert.deepEqual(permOutcome, { outcome: { outcome: "selected", optionId: "allow_1" } });
  });

  it("R2-B08: isolates out-of-window spam tasks, mixed threads, thread_peers, knowledge_policy.matches, daily-context-runtime, and knowledge source-capture/read", async () => {
    const { db, caseRoot } = ctx;
    // In-window clean email 80 in mixed thread with out-of-window spam email 81
    insertEmail(db, {
      id: 80,
      apiMid: "mid_80",
      messageId: "<msg-80@example.com>",
      threadId: "th_r2_mixed",
      subject: "Clean Window Mail",
      fromAddr: "colleague@example.com",
      date: "2026-12-20T09:00:00+08:00",
    });
    insertEmail(db, {
      id: 81,
      apiMid: "mid_81",
      messageId: "<msg-81@example.com>",
      threadId: "th_r2_mixed",
      subject: "Out-of-window Spam Peer",
      fromAddr: "bad.peer@example.com",
      date: "2026-12-19T08:00:00+08:00",
    });
    insertTriage(db, { emailId: 81, state: "spam" });
    insertEmail(db, {
      id: 82,
      apiMid: "mid_82",
      messageId: "<msg-82@example.com>",
      threadId: "th_r2_spam_only",
      subject: "Out-of-window Spam Task Mail",
      fromAddr: "bad.task@example.com",
      date: "2026-12-18T08:00:00+08:00",
    });
    insertTriage(db, { emailId: 82, state: "spam" });

    insertActionItem(db, { id: 801, emailId: 80, description: "Clean Task" });
    insertActionItem(db, { id: 802, emailId: 82, description: "Out-of-window Spam Task" });
    insertEmail(db, {
      id: 83,
      apiMid: "mid_83",
      messageId: "<msg-83@example.com>",
      threadId: "th_r2_clean_solo",
      subject: "Standalone Clean Window Mail",
      fromAddr: "solo@example.com",
      date: "2026-12-20T09:30:00+08:00",
    });

    // Prepare a committed daily run whose briefing contains clean email 80 in mixed thread
    // th_r2_mixed (excluded by R4-M04 whole-thread spam guard) plus standalone clean email 83,
    // while context.tasks (array!), pack.threads, thread_peers, and knowledge_policy.matches
    // reference out-of-window spam 81/82.
    const runId = "daily_r2_b08_test";
    const reportDate = "2026-12-20";
    db.prepare(`
      INSERT INTO pipeline_runs (run_id, pipeline, start_index, end_index, input_count, status, created_at)
      VALUES (?, 'daily', 0, 83, 2, 'ready', '2026-12-20T10:00:00.000Z')
    `).run(runId);
    db.prepare(`
      INSERT INTO pipeline_cursors (pipeline, committed_index, last_run_id, updated_at)
      VALUES ('daily', 83, ?, '2026-12-20T10:00:00.000Z')
      ON CONFLICT(pipeline) DO UPDATE SET committed_index = excluded.committed_index, last_run_id = excluded.last_run_id, updated_at = excluded.updated_at
    `).run(runId);

    const briefing = {
      schema_version: 2,
      pipeline: "daily",
      source: "local-db",
      run_id: runId,
      generated_at: "2026-12-20T10:00:00.000Z",
      analysis_contract: "agent-analysis-v2",
      meta: { date: reportDate, total: 2 },
      cursor: { committed: true, start_exclusive: 0, end_inclusive: 83 },
      dates: [{ date: reportDate, count: 2, text_limit: 2000, guidance: "full" }],
      threads: [{ thread_id: "th_r2_mixed", count: 2 }],
      emails: [
        {
          db_id: 80,
          mail_index: 80,
          api_mid: "mid_80",
          message_id: "<msg-80@example.com>",
          level: "P1",
          date: "2026-12-20T09:00:00+08:00",
          subject: "Clean Window Mail",
          from: "colleague@example.com",
          to: "me@example.com",
          cc: "",
          text: "Clean text",
          attachments: [],
          thread_id: "th_r2_mixed",
          thread_size: 2,
          thread_peers: [
            { subject: "Out-of-window Spam Peer", from: "bad.peer@example.com", date: "2026-12-19T08:00:00+08:00", level: "P2" },
          ],
        },
        {
          db_id: 83,
          mail_index: 83,
          api_mid: "mid_83",
          message_id: "<msg-83@example.com>",
          level: "P1",
          date: "2026-12-20T09:30:00+08:00",
          subject: "Standalone Clean Window Mail",
          from: "solo@example.com",
          to: "me@example.com",
          cc: "",
          text: "Standalone clean text",
          attachments: [],
          thread_id: "th_r2_clean_solo",
          thread_size: 1,
          thread_peers: [],
        },
      ],
    };

    const principal = { principal_id: "local_user", scopes: ["personal"], capabilities: ["knowledge_read"], clearance: "restricted" };
    const signer = {
      sign: (_domain, payload) => Buffer.from(JSON.stringify(payload)).toString("base64url"),
      verify: (_domain, token) => JSON.parse(Buffer.from(token, "base64url").toString("utf8")),
    };

    const context = await prepareDailyAnalysisContext({
      briefing,
      principal,
      signer,
      knowledgePolicy: {
        state: "available",
        version: 1,
        matches: [
          { ref_id: "mail:80", channel_id: "ch_mixed", knowledge_types: ["fact"] },
          { ref_id: "mail:82", channel_id: "ch_spam", knowledge_types: ["fact"] },
          { ref_id: "mail:83", channel_id: "ch_clean", knowledge_types: ["fact"] },
        ],
      },
      local: {
        tasks: async () => ({
          items: [
            { action_id: 801, email_id: 80, thread_id: "th_r2_mixed", description: "Mixed Thread Task" },
            { action_id: 802, email_id: 82, thread_id: "th_r2_spam_only", description: "Out-of-window Spam Task" },
            { action_id: 803, email_id: 83, thread_id: "th_r2_clean_solo", description: "Standalone Clean Task" },
          ],
          complete: true,
        }),
        knowledge: async () => ({ items: [], complete: true }),
      },
    });
    const pages = context.pages;
    const loadEmail = db.prepare("SELECT * FROM emails WHERE api_mid = ?");
    const evidence = issueDailySourceContext({
      briefing,
      accountNamespace: "me@example.com",
      signer,
      loadEmail: (apiMid) => loadEmail.get(apiMid),
    });
    const pack = buildDailyAnalysisPack(briefing, { evidence });
    pack.context_fingerprint = context.fingerprint;
    pack.analysis_plan = planDailyRunShards(pack);
    const scaffold = buildAnalysisScaffold(briefing);
    scaffold.context_fingerprint = context.fingerprint;

    const snapDir = join(caseRoot, "daily-snaps");
    mkdirSync(snapDir, { recursive: true });
    const runtimePaths = {
      agentBrief: join(snapDir, "agent-brief.json"),
      analysisInput: join(snapDir, "analysis-input.json"),
      analysisScaffold: join(snapDir, "analysis-scaffold.json"),
      analysisContext: join(snapDir, "analysis-context.json"),
      analysisContextPages: join(snapDir, "analysis-context-pages.json"),
    };
    writeFileSync(runtimePaths.agentBrief, JSON.stringify(briefing));
    writeFileSync(runtimePaths.analysisInput, JSON.stringify(pack));
    writeFileSync(runtimePaths.analysisScaffold, JSON.stringify(scaffold));
    writeFileSync(runtimePaths.analysisContext, JSON.stringify(context));
    writeFileSync(runtimePaths.analysisContextPages, JSON.stringify(pages));

    // Under desktop-agent-handoff, even though spamIndices.size === 0:
    // - context.tasks (array) filters out email 82's task
    // - pack.threads filters out mixed thread th_r2_mixed
    // - thread_peers filters out Out-of-window Spam Peer
    // - knowledge_policy.matches filters out mail:82
    withCallerEnv("desktop-agent-handoff", () => {
      const readRes = readDailyAnalysisInput({
        db,
        input: { run_id: runId, report_date: reportDate, section: "handoff", max_bytes: 32768 },
        principal,
        signer,
        runContext: { briefing, accountNamespace: "me@example.com" },
        runtimePaths,
        measure: (v) => Buffer.byteLength(JSON.stringify(v), "utf8"),
      });
      const header = readRes.records.find((r) => r.kind === "header");
      const mailRecords = readRes.records.filter((r) => r.kind === "email");
      assert.deepEqual(mailRecords.map((r) => r.email.subject), ["Standalone Clean Window Mail"]);
      assert.deepEqual(header.context.tasks.map((t) => t.email_id), [83]);
      assert.deepEqual(header.context.knowledge_policy.matches.map((m) => m.ref_id), ["mail:83"]);
      assert.deepEqual(mailRecords[0].email.thread_peers, []);

      // Also verify content section drops mixed thread from pack.threads
      const contentRes = readDailyAnalysisInput({
        db,
        input: { run_id: runId, report_date: reportDate, section: "content", max_bytes: 32768 },
        principal,
        signer,
        runContext: { briefing, accountNamespace: "me@example.com" },
        runtimePaths,
        measure: (v) => Buffer.byteLength(JSON.stringify(v), "utf8"),
      });
      const headerContent = JSON.parse(contentRes.fragments[0].json);
      assert.deepEqual(headerContent.analysis_input.threads, []);

      // readLocalDailyContext with db filters spam tasks from pages.tasks
      const ctxPage = readLocalDailyContext({
        input: { run_id: runId, section: "tasks" },
        principal,
        signer,
        briefing,
        db,
        runtimePaths,
      });
      assert.deepEqual(ctxPage.items.map((t) => t.email_id), [83]);
    });

    // Knowledge source-capture skips spam email under desktop-agent-handoff
    const stubResources = {
      registerObject: async () => ({ resource_id: "rs_stub_1" }),
      get: () => ({ created_at: "2026-12-20T00:00:00.000Z" }),
    };
    const capture = createKnowledgeSourceCapture({ db, resources: stubResources, accountNamespace: "me@example.com" });
    await withCallerEnvAsync("desktop-agent-handoff", async () => {
      const prepared = await capture.prepare([
        {
          action: "create",
          sensitivity: "normal",
          citations: [
            { source_ref: { source_kind: "email", locator: { account_key: "me@example.com", api_mid: "mid_80" } } },
            { source_ref: { source_kind: "email", locator: { account_key: "me@example.com", api_mid: "mid_81" } } },
          ],
        },
      ]);
      assert.equal(prepared.captured.length, 1);
    });

    // Knowledge read.js blocks view: "source" referencing spam email with SPAM_BLOCKED
    db.prepare(`
      INSERT INTO knowledge_sources (
        source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
        verification, sensitivity, locator_json, provenance_json, created_by, created_at
      ) VALUES (?, ?, 'email', 'fp_spam_src', 'v1', 'reference_verified', 'normal', ?, '{}', 'tester', '2026-12-20T00:00:00.000Z')
    `).run("ks_spam_test_1", "email:me@example.com:mid_81", JSON.stringify({ account_key: "me@example.com", api_mid: "mid_81" }));
    db.prepare(`
      INSERT INTO knowledge_sources (
        source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
        verification, sensitivity, locator_json, provenance_json, created_by, created_at
      ) VALUES (?, ?, 'email', 'fp_mixed_src', 'v1', 'reference_verified', 'normal', ?, '{}', 'tester', '2026-12-20T00:00:00.000Z')
    `).run("ks_mixed_test_1", "email:me@example.com:mid_80", JSON.stringify({ account_key: "me@example.com", api_mid: "mid_80" }));
    db.prepare(`
      INSERT INTO knowledge_sources (
        source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
        verification, sensitivity, locator_json, provenance_json, created_by, created_at
      ) VALUES (?, ?, 'email', 'fp_clean_src', 'v1', 'reference_verified', 'normal', ?, '{}', 'tester', '2026-12-20T00:00:00.000Z')
    `).run("ks_clean_test_1", "email:me@example.com:mid_83", JSON.stringify({ account_key: "me@example.com", api_mid: "mid_83" }));

    const readSvc = createReadService({ db, readSourceText: () => "source body" });
    withCallerEnv("desktop-agent-handoff", () => {
      const res = readSvc.read({
        principal,
        scope_id: "personal",
        items: [
          { view: "source", source_version_id: "ks_spam_test_1" },
          { view: "source", source_version_id: "ks_mixed_test_1" },
          { view: "source", source_version_id: "ks_clean_test_1" },
        ],
      });
      assert.equal(res.items[0].view, "error");
      assert.equal(res.items[0].error.code, "SPAM_BLOCKED");
      assert.equal(res.items[1].view, "error");
      assert.equal(res.items[1].error.code, "SPAM_BLOCKED");
      assert.equal(res.items[2].view, "source");
      assert.equal(res.items[2].text, "source body");
    });
  });

  it("R2-M07: enforces spam isolation in situations writes/review, contact entities, and topic context bundle whole-thread fail-closed", () => {
    const { db, attachmentRoot } = ctx;
    insertEmail(db, { id: 90, apiMid: "mid_90", threadId: "th_m07_clean", subject: "Alpha Project Plan", fromAddr: "clean.ent@example.com", fromName: "Clean Entity" });
    insertEmail(db, { id: 91, apiMid: "mid_91", threadId: "th_m07_mixed", subject: "Alpha Project Normal Sibling", fromAddr: "clean.ent@example.com", fromName: "Clean Entity" });
    insertEmail(db, { id: 92, apiMid: "mid_92", threadId: "th_m07_mixed", subject: "Alpha Project Spam", fromAddr: "spam.only.ent@example.com", fromName: "Spam Only Entity" });
    insertTriage(db, { emailId: 92, state: "spam" });

    // Populate entities table: one backed solely by spam email 92, one backed by clean email 90
    db.prepare("INSERT INTO entities (type, name, email_addr) VALUES ('person', 'Spam Only Entity', 'spam.only.ent@example.com')").run();
    db.prepare("INSERT INTO entities (type, name, email_addr) VALUES ('person', 'Clean Entity', 'clean.ent@example.com')").run();

    // 1. situations.js blocks creating/attaching spam email, mixed thread, and reviewing spam inbound_id
    const audit = { record: () => ({ event_id: newPublicId("ae") }) };
    const sitSvc = createSituationService({ db, audit });
    withCallerEnv("desktop-agent-handoff", () => {
      assert.throws(
        () => sitSvc.create({ request_id: "req_m07_spam_em_01", actor: "agent", title: "Bad", email_ids: [92] }),
        (err) => err.code === "SPAM_BLOCKED",
      );
      assert.throws(
        () => sitSvc.create({ request_id: "req_m07_spam_th_01", actor: "agent", title: "Bad", thread_ids: ["th_m07_mixed"] }),
        (err) => err.code === "SPAM_BLOCKED",
      );
    });
    const cleanSit = withCallerEnv(undefined, () => sitSvc.create({
      request_id: "req_m07_clean_sit_01",
      actor: "human",
      title: "Mixed review test",
      email_ids: [90, 92],
    }));
    withCallerEnv("desktop-agent-handoff", () => {
      assert.throws(
        () => sitSvc.attachEmail(cleanSit.situation.situation_id, {
          request_id: "req_m07_att_em_01",
          actor: "agent",
          expected_version: 1,
          email_id: 92,
        }),
        (err) => err.code === "SPAM_BLOCKED",
      );
      assert.throws(
        () => sitSvc.attachThread(cleanSit.situation.situation_id, {
          request_id: "req_m07_att_th_01",
          actor: "agent",
          expected_version: 1,
          thread_id: "th_m07_mixed",
        }),
        (err) => err.code === "SPAM_BLOCKED",
      );
      assert.throws(
        () => sitSvc.review(cleanSit.situation.situation_id, {
          request_id: "req_m07_rev_spam_01",
          actor: "agent",
          expected_version: 1,
          observed_inbound_id: 92,
        }),
        (err) => err.code === "SPAM_BLOCKED",
      );
    });

    // 2. contact-directory-store.js excludes spam-only entities under agent handoff
    withCallerEnv(undefined, () => {
      const humanRes = resolveContactQuery({ db, query: "Spam Only Entity" });
      assert.equal(humanRes.contacts.some((c) => c.email === "spam.only.ent@example.com"), true);
    });
    withCallerEnv("desktop-agent-handoff", () => {
      const agentSpamEnt = resolveContactQuery({ db, query: "Spam Only Entity" });
      assert.equal(agentSpamEnt.contacts.some((c) => c.email === "spam.only.ent@example.com"), false);
      const agentCleanEnt = resolveContactQuery({ db, query: "Clean Entity" });
      assert.equal(agentCleanEnt.contacts.some((c) => c.email === "clean.ent@example.com"), true);
    });

    // 3. agent-context-bundle.js --topic applies whole-thread fail-closed exclusion (excludes normal sibling 91 in mixed thread)
    withCallerEnv("desktop-agent-handoff", () => {
      const bundle = readContextBundle(db, { topic: "Alpha Project", attachmentRoot });
      const returnedIds = bundle.thread_emails.map((e) => e.email_id ?? e.id);
      assert.deepEqual(returnedIds, [90]);
    });
  });

  it("R2-M08 & R2-M17: enforces attachment & --input workspace confinement and preserves ReferenceQuote in html-sanitizer", async () => {
    const { db, zymailHome, caseRoot, env } = ctx;
    const workDir = join(caseRoot, "m08-ws");
    const outsideDir = join(caseRoot, "m08-out");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const insideFile = join(workDir, "report.txt");
    const outsideFile = join(outsideDir, "secret.txt");
    const zymailFile = join(zymailHome, "mail.db.copy");
    const insideJson = join(workDir, "req.json");
    const outsideJson = join(outsideDir, "outside-req.json");
    const symlinkJson = join(workDir, "link-req.json");
    writeFileSync(insideFile, "workspace attachment payload");
    writeFileSync(outsideFile, "outside secret payload");
    writeFileSync(zymailFile, "zymail home secret");
    writeFileSync(insideJson, JSON.stringify({ ok: true }));
    writeFileSync(outsideJson, JSON.stringify({ ok: true }));
    const hasSymlinkJson = trySymlinkFile(insideJson, symlinkJson);

    const prevWs = process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
    process.env.ZYMAIL_AGENT_WORKSPACE_CWD = workDir;
    try {
      await withCallerEnvAsync("desktop-agent-handoff", async () => {
        const objectStore = createObjectStore();

        // 1. importLocalAttachment confines strictly to workspace root even if importRoots includes outsideDir
        await assert.rejects(
          () => importLocalAttachment({
            db,
            path: outsideFile,
            actor: "agent",
            requestId: "req_m08_out_0001",
            objectStore,
            importRoots: [outsideDir, workDir],
            requireImportRoots: false,
          }),
          (err) => err.code === "IMPORT_SCOPE_REQUIRED",
        );

        await assert.rejects(
          () => importLocalAttachment({
            db,
            path: zymailFile,
            actor: "agent",
            requestId: "req_m08_home_001",
            objectStore,
            importRoots: [zymailHome],
            requireImportRoots: false,
          }),
          (err) => err.code === "IMPORT_SCOPE_REQUIRED",
        );

        const okImport = await importLocalAttachment({
          db,
          path: insideFile,
          actor: "agent",
          requestId: "req_m08_in_00001",
          objectStore,
          importRoots: [],
          requireImportRoots: true,
        });
        assert.ok(okImport.resource_id);

        // 2. readCommandJsonRequest confines --input to workspace root and blocks symlinks
        await assert.rejects(
          () => readCommandJsonRequest(["--input", outsideJson]),
          (err) => err.code === "INPUT_PATH_FORBIDDEN",
        );
        if (hasSymlinkJson) {
          await assert.rejects(
            () => readCommandJsonRequest(["--input", symlinkJson]),
            (err) => err.code === "INPUT_PATH_FORBIDDEN",
          );
        }
        const okJson = await readCommandJsonRequest(["--input", insideJson]);
        assert.deepEqual(okJson.input, { ok: true });
      });
    } finally {
      if (prevWs === undefined) delete process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
      else process.env.ZYMAIL_AGENT_WORKSPACE_CWD = prevWs;
    }

    // 3. Direct --input readers in attachment-register, drafts, context-pack, and knowledge reject outside workspace
    const handoffEnv = { ...env, ZYMAIL_CALLER: "desktop-agent-handoff", ZYMAIL_AGENT_WORKSPACE_CWD: workDir };

    const attImpOut = runNodeScript(SCRIPT_ATTACHMENT_REGISTER, ["import", "--input", outsideJson, "--agent-json"], handoffEnv, { cwd: workDir });
    assert.equal(attImpOut.status, 1);
    assert.equal(JSON.parse(attImpOut.stdout).code, "ATTACHMENT_IMPORT_INPUT_INVALID");

    if (hasSymlinkJson) {
      const attImpSym = runNodeScript(SCRIPT_ATTACHMENT_REGISTER, ["import", "--input", symlinkJson, "--agent-json"], handoffEnv, { cwd: workDir });
      assert.equal(attImpSym.status, 1);
      assert.equal(JSON.parse(attImpSym.stdout).code, "ATTACHMENT_IMPORT_INPUT_INVALID");
    }

    const draftOut = runNodeScript(SCRIPT_DRAFTS, ["create", "--input", outsideJson, "--agent-json"], handoffEnv, { cwd: workDir });
    assert.equal(draftOut.status, 1);
    assert.equal(JSON.parse(draftOut.stdout).code, "DRAFT_INPUT_FORBIDDEN");

    const ctxPackOut = runNodeScript(SCRIPT_CONTEXT_PACK, ["pack", "--input", outsideJson, "--agent-json"], handoffEnv, { cwd: workDir });
    assert.equal(ctxPackOut.status, 1);
    assert.equal(JSON.parse(ctxPackOut.stdout).code, "CONTEXT_PACK_INPUT_FORBIDDEN");

    const knowledgeOut = runNodeScript(SCRIPT_KNOWLEDGE, ["search", "--input", outsideJson, "--agent-json"], handoffEnv, { cwd: workDir });
    assert.notEqual(knowledgeOut.status, 0);

    // 4. R2-M17 / R3-B01: html-sanitizer strips ReferenceQuote (never persisted in compose html_body)
    // and enforces rel="noreferrer noopener" for target="_blank" links
    assert.equal(
      sanitizeHumanComposeHtml("<p>Reply</p><blockquote class=\"ReferenceQuote\">Quoted</blockquote>"),
      "<p>Reply</p><blockquote>Quoted</blockquote>",
    );
    assert.equal(
      sanitizeHumanComposeHtml("<blockquote class=\"referencequote evil-class\">Quoted</blockquote>"),
      "<blockquote>Quoted</blockquote>",
    );
    assert.equal(
      sanitizeHumanComposeHtml("<a href=\"https://example.com\" target=\"_blank\" rel=\"\">Link</a>"),
      "<a href=\"https://example.com\" target=\"_blank\" rel=\"noreferrer noopener\">Link</a>",
    );
    assert.equal(
      sanitizeHumanComposeHtml("<a href=\"https://example.com\" target=\"_blank\">Link</a>"),
      "<a href=\"https://example.com\" target=\"_blank\" rel=\"noreferrer noopener\">Link</a>",
    );
    assert.equal(
      sanitizeHumanComposeHtml("<a href=\"https://example.com\" target=\"_blank\" rel=\"noopener\">Link</a>"),
      "<a href=\"https://example.com\" target=\"_blank\" rel=\"noreferrer noopener\">Link</a>",
    );
  });

  it("Round 3 Batch A: covers R3-B02/B03/B04/B05/B06, R3-M01/M02/M03/M04/M07, and R3-N01", async () => {
    const { db, env, caseRoot, attachmentRoot, zymailHome } = ctx;
    const workDir = join(caseRoot, "r3-ws");
    const realSub = join(workDir, "real-sub");
    const outsideDir = join(caseRoot, "r3-outside");
    mkdirSync(realSub, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const symLink = join(workDir, "sym-link");
    symlinkDirCrossPlatform(outsideDir, symLink);

    const insideFile = join(workDir, "ok.txt");
    const outsideJson = join(outsideDir, "outside.json");
    writeFileSync(insideFile, "inside content");
    writeFileSync(outsideJson, JSON.stringify({ request_id: "req_r3_test_0001", actor: "agent" }));

    // R3-B02: win32 single quote rejection, backslash path separator allowed, \" rejected, () in array metachar regex
    const winSingle = tokenizeShellCommand("zy-mail query search 'foo'", { platform: "win32" });
    assert.equal(winSingle.ok, false);
    assert.equal(winSingle.detail, "single_quote_win32");

    const winPathSep = tokenizeShellCommand("C:\\tools\\zy-mail.cmd query stats", { platform: "win32" });
    assert.equal(winPathSep.ok, true);
    assert.deepEqual(winPathSep.tokens, ["C:\\tools\\zy-mail.cmd", "query", "stats"]);

    const winQuoteBreakout = tokenizeShellCommand("zy-mail query search foo\\\"bar", { platform: "win32" });
    assert.equal(winQuoteBreakout.ok, false);
    assert.equal(winQuoteBreakout.detail, "backslash_escape");

    const posixBackslash = tokenizeShellCommand("zy-mail query search foo\\bar", { platform: "darwin" });
    assert.equal(posixBackslash.ok, false);
    assert.equal(posixBackslash.detail, "backslash_escape");

    const winArrayParens = parseAndClassifyZyMailCommand(["zy-mail.cmd", "query", "search", "(calc)"], { platform: "win32" });
    assert.equal(winArrayParens.ok, false);
    assert.equal(winArrayParens.reason, "shell_metacharacter");

    // R3-B03: patch parser fail-closed checks + patchText / input inspection + tab separator + .. rejection
    for (const badPatchInput of [
      { patch: "diff --git a/ok.txt b/ok.txt\nnew file mode 120000\n--- /dev/null\n+++ b/ok.txt\n" },
      { patch: "diff --git a/ok.txt b/ok.txt\nGIT binary patch\n--- a/ok.txt\n+++ b/ok.txt\n" },
      { patch: "Index: ok.txt\n--- a/ok.txt\n+++ b/ok.txt\n" },
      { patch: "*** ok.txt\n--- ok.txt\n+++ ok.txt\n" },
      { patch: "diff --git only-one-token\n--- a/ok.txt\n+++ b/ok.txt\n" },
      { patch: "--- a/ok.txt\n+++ x/y/../../outside.txt\n@@ -1 +1 @@\n-a\n+b\n" },
      { patchText: "--- a/../../outside.txt\n+++ b/../../outside.txt\n" },
      { input: "diff --git a/../../outside.txt b/../../outside.txt\n--- a/../../outside.txt\n+++ b/../../outside.txt\n" },
      { input: "*** Begin Patch\n*** Update File: ../../outside.txt\n*** End Patch\n" },
    ]) {
      const res = classifyToolCallPermission({
        toolCall: { kind: "edit", rawInput: badPatchInput },
        sessionCwd: workDir,
        attachmentRoot,
        db,
      });
      assert.equal(res.level, "L3", `Expected L3 for patch input ${JSON.stringify(badPatchInput)}`);
    }

    const applyPatchOk = classifyToolCallPermission({
      toolCall: { kind: "edit", rawInput: { input: "*** Begin Patch\n*** Update File: ok.txt\n*** End Patch\n" } },
      sessionCwd: workDir,
      attachmentRoot,
      db,
    });
    assert.equal(applyPatchOk.level, "L2");

    const tabPatchOk = classifyToolCallPermission({
      toolCall: { kind: "edit", rawInput: { patchText: "---\ta/ok.txt\n+++\tb/ok.txt\n@@ -1 +1 @@\n-old\n+new\n" } },
      sessionCwd: workDir,
      attachmentRoot,
      db,
    });
    assert.equal(tabPatchOk.level, "L2");

    // R3-M01: single-slash file:/path URI and non-file scheme rejection while preserving C:\
    for (const badUri of [
      { uri: "file:/etc/passwd" },
      { uri: "http://example.com/secret" },
      { uri: "data:text/plain,hello" },
      { path: "file:/etc/passwd" },
    ]) {
      const res = classifyToolCallPermission({
        toolCall: { kind: "read", rawInput: badUri },
        sessionCwd: workDir,
        attachmentRoot,
        db,
      });
      assert.equal(res.level, "L3", `Expected L3 for URI ${JSON.stringify(badUri)}`);
    }

    // R3-M04: string command with >1 token plus extra args fails closed as ambiguous
    const ambigCmd = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail query stats", args: ["--json"] } },
      sessionCwd: workDir,
      attachmentRoot,
      db,
    });
    assert.equal(ambigCmd.level, "L3");
    assert.equal(ambigCmd.reason, "ambiguous_command_input");

    // R3-B04 & R4-M41: raw <symlink>/.. traversal blocked even when resolved target is inside workspace,
    // while non-symlink real-sub/../ok.txt remains allowed.
    const okJson = join(workDir, "ok.json");
    writeFileSync(okJson, JSON.stringify({ request_id: "req_r4_m41_0001", actor: "agent", title: "R4-M41" }));
    assert.equal(hasSymlinkSegmentInsideRoot(workDir, "ok.txt"), false);
    assert.equal(hasSymlinkSegmentInsideRoot(workDir, join(workDir, "ok.txt")), false);
    assert.equal(hasSymlinkSegmentInsideRoot(workDir, "real-sub/../ok.txt"), false);
    assert.equal(hasSymlinkSegmentInsideRoot(workDir, `${workDir}/real-sub/../ok.txt`), false);
    assert.equal(hasSymlinkSegmentInsideRoot(workDir, "sym-link/../ok.txt"), true);
    assert.equal(hasSymlinkSegmentInsideRoot(workDir, `${workDir}/sym-link/../ok.txt`), true);

    const wsAlias = join(caseRoot, "r3-ws-alias");
    if (trySymlinkDirCrossPlatform(workDir, wsAlias)) {
      assert.equal(hasSymlinkSegmentInsideRoot(workDir, join(wsAlias, "ok.txt")), true);
    }

    const prevWsR4 = process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
    process.env.ZYMAIL_AGENT_WORKSPACE_CWD = workDir;
    try {
      withCallerEnv("desktop-agent-handoff", () => {
        const realSubRel = assertAgentWorkspacePath("real-sub/../ok.txt", { kind: "input" });
        assert.equal(realSubRel.allowed, true);
        const realSubAbs = assertAgentWorkspacePath(`${workDir}/real-sub/../ok.txt`, { kind: "input" });
        assert.equal(realSubAbs.allowed, true);
        assert.throws(
          () => assertAgentWorkspacePath("sym-link/../ok.txt", { kind: "input" }),
          (err) => err.code === "AGENT_WORKSPACE_PATH_FORBIDDEN",
        );
        assert.throws(
          () => assertAgentWorkspacePath("sym-link/../new.txt", { kind: "output" }),
          (err) => err.code === "AGENT_WORKSPACE_PATH_FORBIDDEN",
        );
      });
    } finally {
      if (prevWsR4 === undefined) delete process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
      else process.env.ZYMAIL_AGENT_WORKSPACE_CWD = prevWsR4;
    }

    const sitTravOut = runNodeScript(
      SCRIPT_SITUATIONS,
      ["create", "--input", "sym-link/../ok.json", "--agent-json"],
      { ...env, ZYMAIL_CALLER: "desktop-agent-handoff", ZYMAIL_AGENT_WORKSPACE_CWD: workDir },
      { cwd: workDir },
    );
    assert.equal(sitTravOut.status, 1);
    assert.equal(JSON.parse(sitTravOut.stdout).code, "SITUATION_INPUT_FORBIDDEN");

    const readTrav = classifyToolCallPermission({
      toolCall: { kind: "read", rawInput: { path: "sym-link/../ok.txt" } },
      sessionCwd: workDir,
      attachmentRoot,
      db,
    });
    assert.equal(readTrav.level, "L3");
    const writeTrav = classifyToolCallPermission({
      toolCall: { kind: "write", rawInput: { path: "sym-link/../new.txt" } },
      sessionCwd: workDir,
      attachmentRoot,
      db,
    });
    assert.equal(writeTrav.level, "L3");

    // R3-B05: zy-mail binary hijack write targets blocked + env hardening
    for (const hijackName of ["zy-mail", "zy-mail.cmd", "zy-mail.exe", "zy-mail.bat", "zy-mail.ps1"]) {
      const res = classifyToolCallPermission({
        toolCall: { kind: "write", rawInput: { path: hijackName } },
        sessionCwd: workDir,
        attachmentRoot,
        db,
      });
      assert.equal(res.level, "L3", `Expected L3 for write hijack ${hijackName}`);
    }
    const winEnv = buildAgentChildEnv({
      baseEnv: {
        PATH: "C:\\Windows\\System32",
        ZYMAIL_CALLER_CWD: "/spoofed",
        ZYMAIL_AGENT_WORKSPACE_CWD: "/spoofed",
      },
      zymailHome,
      platform: "win32",
    });
    assert.equal(winEnv.NoDefaultCurrentDirectoryInExePath, "1");
    assert.equal(winEnv.ZYMAIL_CALLER_CWD, undefined);
    assert.equal(winEnv.ZYMAIL_AGENT_WORKSPACE_CWD, undefined);

    // R3-M02: ACP shim injects caller/transport + win32 .cmd hardening
    const acpShim = ensureManagedCliShimDir({ transport: "acp", tmpRoot: join(caseRoot, "shim-tmp-posix"), platform: "darwin" });
    const acpShimText = readFileSync(acpShim.shimPath, "utf8");
    assert.match(acpShimText, /ZYMAIL_CALLER='desktop-agent-handoff'/);
    assert.match(acpShimText, /ZYMAIL_AGENT_TRANSPORT='acp'/);

    const winAcpShim = ensureManagedCliShimDir({ transport: "acp", tmpRoot: join(caseRoot, "shim-tmp-win"), platform: "win32" });
    const winAcpText = readFileSync(winAcpShim.shimPath, "utf8");
    assert.match(winAcpText, /setlocal EnableExtensions DisableDelayedExpansion/);
    assert.match(winAcpText, /set "ERRORLEVEL="/);
    assert.match(winAcpText, /set "ZYMAIL_CALLER=desktop-agent-handoff"/);
    assert.match(winAcpText, /set "ZYMAIL_AGENT_TRANSPORT=acp"/);
    assert.match(winAcpText, /exit \/b %ERRORLEVEL%/);

    const winHeadlessShim = ensureManagedCliShimDir({ transport: "headless", tmpRoot: join(caseRoot, "shim-tmp-win-h"), platform: "win32" });
    const winHeadlessText = readFileSync(winHeadlessShim.shimPath, "utf8");
    assert.match(winHeadlessText, /setlocal EnableExtensions DisableDelayedExpansion/);
    assert.match(winHeadlessText, /set "ERRORLEVEL="/);
    assert.match(winHeadlessText, /exit \/b %ERRORLEVEL%/);

    // R3-B06: situations.js and topics.js enforce workspace confinement
    const handoffEnv = { ...env, ZYMAIL_CALLER: "desktop-agent-handoff", ZYMAIL_AGENT_WORKSPACE_CWD: workDir };
    const sitOut = runNodeScript(SCRIPT_SITUATIONS, ["create", "--input", outsideJson, "--agent-json"], handoffEnv, { cwd: workDir });
    assert.equal(sitOut.status, 1);
    assert.equal(JSON.parse(sitOut.stdout).code, "SITUATION_INPUT_FORBIDDEN");

    const topOut = runNodeScript(SCRIPT_TOPICS, ["create", "--input", outsideJson, "--agent-json"], handoffEnv, { cwd: workDir });
    assert.equal(topOut.status, 1);
    assert.equal(JSON.parse(topOut.stdout).code, "TOPIC_INPUT_FORBIDDEN");

    // R3-M07: secret & home-path redaction in utils.js and permission-policy.js
    const secretHome = join(caseRoot, "fake-home");
    const fakeAnthropicKey = ["sk-ant-api03", "abcdefghijklmnop"].join("-");
    const fakeGithubToken = ["ghp", "1234567890abcdefghij"].join("_");
    const fakeSlackToken = ["xoxb", "123456", "abcdef"].join("-");
    const fakeOpenAiKey = ["sk", "1234567890abcdef"].join("-");
    const dirtyTitle = `Run ${secretHome}/doc with ${fakeAnthropicKey} ${fakeGithubToken} ${fakeSlackToken} Bearer mysecret.tok password=hunter2`;
    const cleanTitle = sanitizeToolTitle(dirtyTitle, { home: secretHome });
    assert.ok(!cleanTitle.includes(fakeAnthropicKey));
    assert.ok(!cleanTitle.includes(fakeGithubToken));
    assert.ok(!cleanTitle.includes(fakeSlackToken));
    assert.ok(!cleanTitle.includes("mysecret.tok"));
    assert.ok(!cleanTitle.includes("hunter2"));
    assert.ok(!cleanTitle.includes(secretHome));
    assert.ok(sanitizeDisplayText(fakeOpenAiKey, { maxChars: 100 }).includes("[redacted]"));

    const sanitizedPerm = classifyToolCallPermission({
      toolCall: {
        kind: "execute",
        title: dirtyTitle,
        rawInput: { command: `zy-mail query search ${fakeAnthropicKey}` },
      },
      sessionCwd: workDir,
      attachmentRoot,
      db,
      home: secretHome,
    });
    assert.ok(!sanitizedPerm.title.includes(fakeAnthropicKey));
    assert.ok(!sanitizedPerm.commandDisplay.includes(fakeAnthropicKey));

    // R3-N01: assertAgentWorkspacePath kind=output does not swallow custom onError with E* code
    const prevWs = process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
    process.env.ZYMAIL_AGENT_WORKSPACE_CWD = workDir;
    try {
      withCallerEnv("desktop-agent-handoff", () => {
        assert.throws(
          () => assertAgentWorkspacePath(insideFile, {
            kind: "output",
            onError: () => Object.assign(new Error("custom exists"), { code: "E_CUSTOM_EXISTS" }),
          }),
          (err) => err.code === "E_CUSTOM_EXISTS",
        );
      });
    } finally {
      if (prevWs === undefined) delete process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
      else process.env.ZYMAIL_AGENT_WORKSPACE_CWD = prevWs;
    }

    // R3-N01 & R4-M33: runInProcessAgentScript restores process.cwd(), env overrides, and process.argv in finally
    const savedCwd = process.cwd();
    const savedCallerCwd = process.env.ZYMAIL_CALLER_CWD;
    const savedAgentJson = process.env.ZYMAIL_AGENT_JSON;
    const savedCommand = process.env.ZYMAIL_COMMAND;
    const savedArgv = [...process.argv];
    const savedExitCode = process.exitCode;
    delete process.env.ZYMAIL_CALLER_CWD;
    delete process.env.ZYMAIL_AGENT_JSON;
    delete process.env.ZYMAIL_COMMAND;
    try {
      process.chdir(workDir);
      const expectedCwd = process.cwd();
      await runInProcessAgentScript(join(caseRoot, "nonexistent-script.js"), "help", []);
      assert.equal(process.cwd(), expectedCwd);
      assert.equal(process.env.ZYMAIL_CALLER_CWD, undefined);
      assert.equal(process.env.ZYMAIL_AGENT_JSON, undefined);
      assert.equal(process.env.ZYMAIL_COMMAND, undefined);
      assert.deepEqual(process.argv, savedArgv);
    } finally {
      process.exitCode = savedExitCode;
      process.chdir(savedCwd);
      process.argv = savedArgv;
      if (savedCallerCwd === undefined) delete process.env.ZYMAIL_CALLER_CWD;
      else process.env.ZYMAIL_CALLER_CWD = savedCallerCwd;
      if (savedAgentJson === undefined) delete process.env.ZYMAIL_AGENT_JSON;
      else process.env.ZYMAIL_AGENT_JSON = savedAgentJson;
      if (savedCommand === undefined) delete process.env.ZYMAIL_COMMAND;
      else process.env.ZYMAIL_COMMAND = savedCommand;
    }

    // R3-M03: exact email matching in contact directory, subject-bridged whole-thread spam exclusion,
    // and situations.js spam pending action exclusion
    insertEmail(db, {
      id: 901,
      threadId: "th_r3_clean_sub",
      subject: "Quarterly Budget Review",
      fromAddr: "ba@example.com",
      fromName: "Clean BA",
      toAddr: "me@example.com, ba@example.com",
    });
    insertEmail(db, {
      id: 902,
      threadId: "th_r3_spam_sub",
      subject: "Re: Quarterly Budget Review",
      fromAddr: "a@example.com",
      fromName: "Spam A",
      toAddr: "me@example.com",
    });
    insertTriage(db, { emailId: 902, state: "spam" });
    insertEmail(db, {
      id: 903,
      threadId: "th_r3_spam_sub",
      subject: "Re: Quarterly Budget Review",
      fromAddr: "peer@example.com",
      fromName: "Clean Peer In Mixed Thread",
      toAddr: "me@example.com",
    });

    db.prepare("INSERT INTO entities (type, name, email_addr) VALUES ('person', 'Clean BA', 'ba@example.com')").run();
    db.prepare("INSERT INTO entities (type, name, email_addr) VALUES ('person', 'Spam A', 'a@example.com')").run();

    const sitService = createSituationService({ db, audit: { record: () => ({ event_id: "evt_r3" }) } });
    const sit = sitService.create({
      request_id: newPublicId("req"),
      actor: "tester",
      title: "R3 Situation",
      priority: "P1",
      status: "active",
    });
    insertActionItem(db, { id: 9001, emailId: 902, description: "Spam pending task" });
    db.prepare("UPDATE action_items SET situation_id = ? WHERE id = 9001").run(sit.situation.situation_id);

    withCallerEnv("desktop-agent-handoff", () => {
      const baResolved = resolveContactQuery({ db, query: "Clean BA" });
      assert.ok(baResolved.contacts.some((c) => c.email === "ba@example.com"), "ba@example.com must not be excluded by substring a@example.com");
      const aResolved = resolveContactQuery({ db, query: "Spam A" });
      assert.ok(!aResolved.contacts.some((c) => c.email === "a@example.com"), "spam-only a@example.com must be excluded");

      const bundle = readContextBundle(db, { emailId: 901, attachmentRoot });
      assert.deepEqual(bundle.thread_emails.map((e) => e.email_id ?? e.id), [901], "subject-bridged sibling in mixed spam thread must be excluded");

      const completed = sitService.update(sit.situation.situation_id, {
        request_id: newPublicId("req"),
        actor: "agent",
        expected_version: sit.situation.version,
        status: "completed",
      });
      assert.equal(completed.situation.status, "completed");
    });
  });

  it("Round 4 Batch A: covers R4-B05, R4-B07, R4-M01, R4-M02, R4-M03, R4-M06, R4-M07, and R4-N01", async () => {
    const { db, caseRoot, attachmentRoot, zymailHome } = ctx;
    const workDir = join(caseRoot, "r4-ws");
    const outsideDir = join(caseRoot, "r4-outside");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const targetFile = join(workDir, "target.txt");
    writeFileSync(targetFile, "r4 target payload");

    // R4-B05: diff content entries, missing diff path, alternate patch keys, and headless Update File
    const diffEscape = classifyToolCallPermission({
      toolCall: {
        kind: "edit",
        locations: [{ path: join(workDir, "notes.md") }],
        content: [{ type: "diff", path: "/outside/escape.txt" }],
      },
      sessionCwd: workDir,
      attachmentRoot,
      db,
    });
    assert.equal(diffEscape.level, "L3");

    const diffMissingPath = classifyToolCallPermission({
      toolCall: {
        kind: "edit",
        locations: [{ path: join(workDir, "notes.md") }],
        content: [{ type: "diff" }],
      },
      sessionCwd: workDir,
      attachmentRoot,
      db,
    });
    assert.equal(diffMissingPath.level, "L3");

    for (const patchKey of ["patch_text", "unified_diff", "unifiedDiff"]) {
      const res = classifyToolCallPermission({
        toolCall: {
          kind: "edit",
          rawInput: { [patchKey]: "--- a/../../outside.txt\n+++ b/../../outside.txt\n@@ -1 +1 @@\n-a\n+b\n" },
        },
        sessionCwd: workDir,
        attachmentRoot,
        db,
      });
      assert.equal(res.level, "L3", `Expected L3 for rawInput.${patchKey} outside cwd`);
    }

    const headlessPatch = classifyToolCallPermission({
      toolCall: {
        kind: "edit",
        rawInput: { input: "*** Update File: /outside/file\n@@\n-old\n+new\n" },
      },
      sessionCwd: workDir,
      attachmentRoot,
      db,
    });
    assert.equal(headlessPatch.level, "L3");

    // R4-B07: buildAgentChildEnv strips secrets and loader/shell injection variables
    const hardenedEnv = buildAgentChildEnv({
      baseEnv: {
        PATH: "/usr/bin:/bin",
        EMAIL_PASSWORD: ["pass", "word", "123"].join("-"),
        ZYMAIL_CUSTOM_SECRET: ["sec", "ret"].join("-"),
        ZYMAIL_LOCAL_API_TOKEN: ["tok", "local"].join("-"),
        LD_PRELOAD: "/tmp/evil.so",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        BASH_ENV: "/tmp/evil.sh",
        ENV: "/tmp/evil.sh",
        ZDOTDIR: "/tmp/evil-zdot",
        PYTHONSTARTUP: "/tmp/evil.py",
        PERL5OPT: "-Mevil",
        RUBYOPT: "-revil",
        NODE_EXTRA_CA_CERTS: "/etc/ssl/custom-ca.pem",
      },
      zymailHome,
      transport: "acp",
    });
    for (const forbiddenKey of [
      "EMAIL_PASSWORD",
      "ZYMAIL_CUSTOM_SECRET",
      "ZYMAIL_LOCAL_API_TOKEN",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "BASH_ENV",
      "ENV",
      "ZDOTDIR",
      "PYTHONSTARTUP",
      "PERL5OPT",
      "RUBYOPT",
    ]) {
      assert.equal(hardenedEnv[forbiddenKey], undefined, `${forbiddenKey} must be stripped`);
    }
    assert.equal(hardenedEnv.ZYMAIL_HOME, zymailHome);
    assert.equal(hardenedEnv.ZYMAIL_CALLER, "desktop-agent-handoff");
    assert.equal(hardenedEnv.ZYMAIL_AGENT_TRANSPORT, "acp");
    assert.equal(hardenedEnv.NODE_EXTRA_CA_CERTS, "/etc/ssl/custom-ca.pem");

    // R4-M01: Windows zy-mail binary hijack variants rejected across guard helpers
    const winHijackTargets = [
      "zy-mail.cmd.",
      "zy-mail.exe.",
      "zy-mail.",
      "zy-mail ",
      "zy-mail::$DATA",
      "zy-mail.cmd",
    ];
    const prevWsM01 = process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
    process.env.ZYMAIL_AGENT_WORKSPACE_CWD = workDir;
    try {
      withCallerEnv("desktop-agent-handoff", () => {
        for (const target of winHijackTargets) {
          assert.equal(isForbiddenZymailWriteTarget(target, { platform: "win32" }), true, `Expected forbidden target ${JSON.stringify(target)}`);
          assert.throws(
            () => assertAgentWorkspacePath(target, { kind: "output", platform: "win32" }),
            (err) => err.code === "AGENT_WORKSPACE_PATH_FORBIDDEN" && err.reason === "forbidden_target",
          );
          const perm = classifyToolCallPermission({
            toolCall: { kind: "write", rawInput: { path: target } },
            sessionCwd: workDir,
            attachmentRoot,
            db,
            platform: "win32",
          });
          assert.equal(perm.level, "L3", `Expected L3 for win32 write target ${JSON.stringify(target)}`);
        }
      });
    } finally {
      if (prevWsM01 === undefined) delete process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
      else process.env.ZYMAIL_AGENT_WORKSPACE_CWD = prevWsM01;
    }

    // R4-M02: isStoredAttachmentPathAllowed enforces exact case (on case-sensitive FS) and inode/path binding
    insertEmail(db, { id: 950, apiMid: "mid_r4_950", threadId: "th_r4_m02_clean", subject: "R4-M02 clean" });
    const attDir = join(attachmentRoot, "r4-m02");
    mkdirSync(attDir, { recursive: true });
    const lowerAtt = join(attDir, "report.txt");
    writeFileSync(lowerAtt, "clean attachment bytes");
    insertAttachment(db, { id: 9501, emailId: 950, filename: "report.txt", parsedPath: "r4-m02/report.txt" });
    assert.equal(isStoredAttachmentPathAllowed(db, lowerAtt, { attachmentRoot }), true);

    // A hard-link under a different unregistered filename must still be rejected
    const hardLinkAlias = join(attDir, "other-name.txt");
    linkSync(lowerAtt, hardLinkAlias);
    assert.equal(isStoredAttachmentPathAllowed(db, hardLinkAlias, { attachmentRoot }), false);

    const upperAtt = join(attDir, "Report.txt");
    if (!existsSync(upperAtt)) {
      writeFileSync(upperAtt, "different case file");
      assert.equal(isStoredAttachmentPathAllowed(db, upperAtt, { attachmentRoot }), false);
    }

    // R4-M03: importLocalAttachment rejects un-collapsed link/../target.txt; resolveCallerPaths preserves <symlink>/..
    const realSubM03 = join(workDir, "real-sub-m03");
    mkdirSync(realSubM03, { recursive: true });
    const symDir = join(workDir, "link");
    const hasSymDir = trySymlinkDirCrossPlatform(realSubM03, symDir);
    const prevWsM03 = process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
    process.env.ZYMAIL_AGENT_WORKSPACE_CWD = workDir;
    try {
      await withCallerEnvAsync("desktop-agent-handoff", async () => {
        if (hasSymDir) {
          const objectStore = createObjectStore();
          await assert.rejects(
            () => importLocalAttachment({
              db,
              path: `${workDir}${sep}link${sep}..${sep}target.txt`,
              actor: "agent",
              requestId: "req_r4_m03_0001",
              objectStore,
              importRoots: [workDir],
              requireImportRoots: true,
            }),
            (err) => err.code === "ATTACHMENT_IMPORT_SYMLINK_REFUSED",
          );
        }
        const resolved = resolveCallerPaths(["--input", "link/../req.json"], "situation");
        assert.deepEqual(resolved, ["--input", `${process.cwd()}${sep}link/../req.json`]);
      });
    } finally {
      if (prevWsM03 === undefined) delete process.env.ZYMAIL_AGENT_WORKSPACE_CWD;
      else process.env.ZYMAIL_AGENT_WORKSPACE_CWD = prevWsM03;
    }

    // R4-M06: assertAgentRunSourceAllowed(mode: "continue") blocks thread run whose thread_id was NULL once assigned to a spam thread
    insertEmail(db, { id: 970, apiMid: "mid_r4_970", threadId: null, subject: "R4-M06 late thread" });
    insertEmail(db, { id: 971, apiMid: "mid_r4_971", threadId: "th_r4_m06_late", subject: "R4-M06 spam sibling" });
    insertTriage(db, { emailId: 971, state: "spam" });
    assert.deepEqual(
      assertAgentRunSourceAllowed(db, { mode: "continue", run: { source_kind: "thread", email_id: 970, thread_id: null } }),
      { ok: true },
    );
    db.prepare("UPDATE emails SET thread_id = 'th_r4_m06_late' WHERE id = 970").run();
    assert.throws(
      () => assertAgentRunSourceAllowed(db, { mode: "continue", run: { source_kind: "thread", email_id: 970, thread_id: null } }),
      (err) => err.code === "SPAM_BLOCKED",
    );

    // R4-M07: html-sanitizer strips tab/backslash scheme-relative URLs while preserving rel="noreferrer noopener"
    assert.equal(
      sanitizeHumanComposeHtml('<blockquote cite="/&#x09;/evil.example">Q</blockquote>'),
      "<blockquote>Q</blockquote>",
    );
    assert.equal(
      sanitizeHumanComposeHtml('<blockquote cite="/\\evil.example">Q</blockquote>'),
      "<blockquote>Q</blockquote>",
    );
    assert.equal(
      sanitizeHumanComposeHtml('<a href="/\\evil.example" target="_blank">Link</a>'),
      '<a target="_blank" rel="noreferrer noopener">Link</a>',
    );

    // R4-N01: tokenizeShellCommand rejects C0/C1 control chars and unquoted Unicode whitespace
    for (const ctrlCmd of ["zy-mail query stats\x0b", "zy-mail query stats\x1b[31m", "zy-mail query stats\x7f"]) {
      const res = tokenizeShellCommand(ctrlCmd);
      assert.equal(res.ok, false);
      assert.equal(res.reason, "shell_metacharacter");
      assert.equal(res.detail, "control_character");
    }
    for (const wsCmd of ["zy-mail\u00A0query\u00A0stats", "zy-mail\u3000query\u3000stats"]) {
      const res = tokenizeShellCommand(wsCmd);
      assert.equal(res.ok, false);
      assert.equal(res.reason, "shell_metacharacter");
      assert.equal(res.detail, "unicode_whitespace");
    }
  });

  it("Round 4 Batch B: covers R4-B06, R4-M04, and R4-M05 knowledge/daily/draft spam isolation", async () => {
    const { db, caseRoot, attachmentRoot } = ctx;
    const nowIso = "2026-12-20T12:00:00.000Z";

    insertEmail(db, { id: 940, apiMid: "1:clean_940", threadId: "th_r4_b06_clean", subject: "R4-B06 clean email" });
    insertEmail(db, { id: 941, apiMid: "1:mixed_clean_941", threadId: "th_r4_b06_mixed", subject: "R4-B06 clean in mixed thread" });
    insertEmail(db, { id: 942, apiMid: "2:mixed_spam_942", threadId: "th_r4_b06_mixed", subject: "R4-B06 spam sibling", hasAttachment: 1 });
    insertTriage(db, { emailId: 942, state: "spam" });
    insertAttachment(db, { id: 9421, emailId: 942, filename: "spam-doc.pdf", remoteId: "att_r4_spam_942" });

    // Knowledge sources covering clean, 1:<bare> api_mid, V2 remote_id attachment, whole-thread spam, and derived chain
    const insertSource = db.prepare(`
      INSERT INTO knowledge_sources (
        source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
        parent_source_version_id, verification, sensitivity, locator_json, provenance_json, created_by, created_at
      ) VALUES (?, ?, ?, ?, 'v1', ?, 'reference_verified', 'normal', ?, '{}', 'tester', ?)
    `);
    insertSource.run("ks_r4_clean", "email:me@example.com:1:clean_940", "email", "fp_r4_clean", null, JSON.stringify({ api_mid: "1:clean_940" }), nowIso);
    insertSource.run("ks_r4_spam_mid", "email:me@example.com:1:mixed_spam_942", "email", "fp_r4_spam_mid", null, JSON.stringify({ api_mid: "1:mixed_spam_942" }), nowIso);
    insertSource.run("ks_r4_att_v2", "att:me@example.com:att_r4_spam_942", "attachment", "fp_r4_att_v2", null, JSON.stringify({ api_mid: "2:mixed_spam_942", remote_id: "att_r4_spam_942" }), nowIso);
    insertSource.run("ks_r4_whole_thread", "email:me@example.com:1:mixed_clean_941", "email", "fp_r4_whole_thread", null, JSON.stringify({ api_mid: "1:mixed_clean_941" }), nowIso);
    insertSource.run("ks_r4_derived_spam", "derived:r4_spam", "derived", "fp_r4_derived_spam", "ks_r4_spam_mid", "{}", nowIso);

    // R4-B06: isKnowledgeSourceSpam catches 1:<bare>, V2 remote_id, whole-thread spam, and derived parent chain
    assert.equal(isKnowledgeSourceSpam(db, { source_version_id: "ks_r4_clean" }), false);
    assert.equal(isKnowledgeSourceSpam(db, { source_version_id: "ks_r4_spam_mid" }), true);
    assert.equal(isKnowledgeSourceSpam(db, { source_version_id: "ks_r4_att_v2" }), true);
    assert.equal(isKnowledgeSourceSpam(db, { source_version_id: "ks_r4_whole_thread" }), true);
    assert.equal(isKnowledgeSourceSpam(db, { source_version_id: "ks_r4_derived_spam" }), true);

    const makeCitations = (sourceVersionId) => JSON.stringify([{ id: "cit_1", source_version_id: sourceVersionId }]);
    const makeDoc = (text) => JSON.stringify({
      schema_version: 1,
      blocks: [{ id: "blk_1", kind: "paragraph", text, citation_ids: ["cit_1"] }],
    });

    const insertEntry = db.prepare(`
      INSERT INTO knowledge_entries (
        entry_id, scope_id, kind, status, sensitivity, current_revision_id, version, index_version, created_at, updated_at
      ) VALUES (?, 'personal', 'fact', 'active', 'normal', ?, ?, 0, ?, ?)
    `);
    const insertRev = db.prepare(`
      INSERT INTO knowledge_revisions (
        revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
        document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 'tester', ?)
    `);

    const keCleanId = newPublicId("ke");
    const keSpamCurrId = newPublicId("ke");
    const keSpamHistId = newPublicId("ke");
    const keHsCleanId = newPublicId("ke");
    const keHsSpamId = newPublicId("ke");

    db.transaction(() => {
      insertEntry.run(keCleanId, "kr_r4_clean_1", 1, nowIso, nowIso);
      insertRev.run("kr_r4_clean_1", keCleanId, 1, null, "create", "Clean r4b06probe entry", "Clean claim r4b06probe", makeDoc("Clean doc r4b06probe"), makeCitations("ks_r4_clean"), "ch_r4_clean_1", "rh_r4_clean_1", nowIso);

      insertEntry.run(keSpamCurrId, "kr_r4_spam_curr_1", 1, nowIso, nowIso);
      insertRev.run("kr_r4_spam_curr_1", keSpamCurrId, 1, null, "create", "Spam r4b06probe entry", "Spam claim r4b06probe", makeDoc("Spam doc r4b06probe"), makeCitations("ks_r4_spam_mid"), "ch_r4_spam_curr_1", "rh_r4_spam_curr_1", nowIso);

      insertEntry.run(keSpamHistId, "kr_r4_spam_hist_2", 2, nowIso, nowIso);
      insertRev.run("kr_r4_spam_hist_1", keSpamHistId, 1, null, "create", "Old spam rev", "Old spam claim", makeDoc("Old spam doc"), makeCitations("ks_r4_spam_mid"), "ch_r4_hist_1", "rh_r4_hist_1", nowIso);
      insertRev.run("kr_r4_spam_hist_2", keSpamHistId, 2, "kr_r4_spam_hist_1", "revise", "New clean rev", "New clean claim", makeDoc("New clean doc"), makeCitations("ks_r4_clean"), "ch_r4_hist_2", "rh_r4_hist_2", nowIso);

      insertEntry.run(keHsCleanId, "kr_r4_hs_clean_1", 1, nowIso, nowIso);
      insertRev.run("kr_r4_hs_clean_1", keHsCleanId, 1, null, "create", "Clean hindsight entry", "Clean hindsight", makeDoc("Clean hindsight doc"), makeCitations("ks_r4_clean"), "ch_r4_hs_clean_1", "rh_r4_hs_clean_1", nowIso);

      insertEntry.run(keHsSpamId, "kr_r4_hs_spam_1", 1, nowIso, nowIso);
      insertRev.run("kr_r4_hs_spam_1", keHsSpamId, 1, null, "create", "Spam hindsight entry", "Spam hindsight", makeDoc("Spam hindsight doc"), makeCitations("ks_r4_derived_spam"), "ch_r4_hs_spam_1", "rh_r4_hs_spam_1", nowIso);
    })();

    const termSvc = createTermService({ db });
    termSvc.indexEntry(keCleanId, "kr_r4_clean_1");
    termSvc.indexEntry(keSpamCurrId, "kr_r4_spam_curr_1");
    termSvc.indexEntry(keSpamHistId, "kr_r4_spam_hist_2");

    const principal = { principal_id: "local_user", scopes: ["personal"], capabilities: ["knowledge_read"], clearance: "restricted" };
    const readSvc = createReadService({ db, readSourceText: () => "source text" });
    const searchSvc = createSearchService({ db, index: termSvc });

    // Context linking both clean and spam knowledge entries to verify readRelatedKnowledge & contexts.linkedKnowledge
    const audit = { record: () => ({ event_id: newPublicId("ae") }) };
    const sitSvc = createSituationService({ db, audit });
    const ctxSvc = createContextService({ db, audit });
    const sit = withCallerEnv(undefined, () => sitSvc.create({
      request_id: "req_r4_b06_sit_01",
      actor: "tester",
      title: "R4-B06 sit",
      email_ids: [940],
    }));
    const topicCtx = withCallerEnv(undefined, () => ctxSvc.create({
      request_id: "req_r4_b06_ctx_01",
      actor: "tester",
      kind: "topic",
      title: "R4-B06 topic",
    }));
    withCallerEnv(undefined, () => {
      ctxSvc.link({
        context_id: topicCtx.context.context_id,
        request_id: "req_r4_b06_link_sit",
        actor: "tester",
        expected_version: 1,
        target: { type: "situation", id: sit.situation.situation_id },
      });
      ctxSvc.link({
        context_id: topicCtx.context.context_id,
        request_id: "req_r4_b06_link_k1",
        actor: "tester",
        expected_version: 2,
        target: { type: "knowledge", id: keCleanId },
      });
      ctxSvc.link({
        context_id: topicCtx.context.context_id,
        request_id: "req_r4_b06_link_k2",
        actor: "tester",
        expected_version: 3,
        target: { type: "knowledge", id: keSpamCurrId },
      });
    });

    withCallerEnv("desktop-agent-handoff", () => {
      const readRes = readSvc.read({
        principal,
        scope_id: "personal",
        items: [
          { view: "summary", entry_id: keSpamCurrId },
          { view: "history", entry_id: keSpamCurrId },
          { view: "document", entry_id: keSpamCurrId },
          { view: "history", entry_id: keSpamHistId },
          { view: "summary", entry_id: keCleanId },
        ],
      });
      for (const idx of [0, 1, 2, 3]) {
        assert.equal(readRes.items[idx].view, "error");
        assert.equal(readRes.items[idx].error.code, "SPAM_BLOCKED");
      }
      assert.equal(readRes.items[4].view, "summary");
      assert.equal(readRes.items[4].summary.entry_id, keCleanId);

      const recalled = searchSvc.search({ principal, scope_id: "personal", purpose: "recall", query: "r4b06probe" });
      assert.ok(recalled.items.some((i) => i.entry_id === keCleanId));
      assert.ok(!recalled.items.some((i) => i.entry_id === keSpamCurrId));

      const browsed = searchSvc.search({ principal, scope_id: "personal", purpose: "browse", query: "" });
      assert.ok(browsed.items.some((i) => i.entry_id === keCleanId));
      assert.ok(!browsed.items.some((i) => i.entry_id === keSpamCurrId));

      const bundle = readContextBundle(db, { emailId: 940, attachmentRoot });
      assert.ok(bundle.related_knowledge.some((k) => k.entry_id === keCleanId));
      assert.ok(!bundle.related_knowledge.some((k) => k.entry_id === keSpamCurrId));

      const ctxDetail = ctxSvc.get({ context_id: topicCtx.context.context_id });
      assert.deepEqual(ctxDetail.linked_knowledge.map((k) => k.entry_id), [keCleanId]);
    });

    // R4-M04: filterDailyAnalysisForAgentHandoff blocks whole-thread spam in briefing.emails
    // and filters context.local_knowledge / context.hindsight; readDailyContextPage filters local_knowledge.
    insertEmail(db, { id: 960, apiMid: "mid_r4_960", threadId: "th_r4_m04_mixed", subject: "Clean in mixed thread" });
    insertEmail(db, { id: 961, apiMid: "mid_r4_961", threadId: "th_r4_m04_mixed", subject: "Spam sibling" });
    insertTriage(db, { emailId: 961, state: "spam" });
    insertEmail(db, { id: 962, apiMid: "mid_r4_962", threadId: "th_r4_m04_clean", subject: "Standalone clean mail" });

    const runId = "daily_r4_m04_test";
    const reportDate = "2026-12-20";
    db.prepare(`
      INSERT INTO pipeline_runs (run_id, pipeline, start_index, end_index, input_count, status, created_at)
      VALUES (?, 'daily', 0, 962, 2, 'ready', ?)
    `).run(runId, nowIso);
    db.prepare(`
      INSERT INTO pipeline_cursors (pipeline, committed_index, last_run_id, updated_at)
      VALUES ('daily', 962, ?, ?)
      ON CONFLICT(pipeline) DO UPDATE SET committed_index = excluded.committed_index, last_run_id = excluded.last_run_id, updated_at = excluded.updated_at
    `).run(runId, nowIso);

    const briefing = {
      schema_version: 2,
      pipeline: "daily",
      source: "local-db",
      run_id: runId,
      generated_at: nowIso,
      analysis_contract: "agent-analysis-v2",
      meta: { date: reportDate, total: 2 },
      cursor: { committed: true, start_exclusive: 0, end_inclusive: 962 },
      dates: [{ date: reportDate, count: 2, text_limit: 2000, guidance: "full" }],
      threads: [{ thread_id: "th_r4_m04_mixed", count: 2 }],
      emails: [
        {
          db_id: 960,
          mail_index: 960,
          api_mid: "mid_r4_960",
          message_id: "<msg-960@example.com>",
          level: "P1",
          date: "2026-12-20T09:00:00+08:00",
          subject: "Clean in mixed thread",
          from: "peer@example.com",
          to: "me@example.com",
          cc: "",
          text: "Clean text",
          attachments: [],
          thread_id: "th_r4_m04_mixed",
          thread_size: 2,
          thread_peers: [],
        },
        {
          db_id: 962,
          mail_index: 962,
          api_mid: "mid_r4_962",
          message_id: "<msg-962@example.com>",
          level: "P1",
          date: "2026-12-20T09:30:00+08:00",
          subject: "Standalone clean mail",
          from: "peer@example.com",
          to: "me@example.com",
          cc: "",
          text: "Standalone text",
          attachments: [],
          thread_id: "th_r4_m04_clean",
          thread_size: 1,
          thread_peers: [],
        },
      ],
    };

    const signer = {
      sign: (_domain, payload) => Buffer.from(JSON.stringify(payload)).toString("base64url"),
      verify: (_domain, token) => JSON.parse(Buffer.from(token, "base64url").toString("utf8")),
    };
    const context = await prepareDailyAnalysisContext({
      briefing,
      principal,
      signer,
      local: {
        tasks: async () => ({ items: [], complete: true }),
        knowledge: async () => ({
          items: [
            { entry_id: keCleanId, title: "Clean local", claim: "Clean" },
            { entry_id: keSpamCurrId, title: "Spam local", claim: "Spam" },
          ],
          complete: true,
        }),
      },
      memoryProvider: {
        recall: async () => ({
          state: "complete",
          items: [
            { entry_id: keHsCleanId, title: "Clean hindsight", claim: "Clean" },
            { entry_id: keHsSpamId, title: "Spam hindsight", claim: "Spam" },
          ],
        }),
      },
    });
    const pages = context.pages;
    const loadEmail = db.prepare("SELECT * FROM emails WHERE api_mid = ?");
    const evidence = issueDailySourceContext({
      briefing,
      accountNamespace: "me@example.com",
      signer,
      loadEmail: (apiMid) => loadEmail.get(apiMid),
    });
    const pack = buildDailyAnalysisPack(briefing, { evidence });
    pack.context_fingerprint = context.fingerprint;
    pack.analysis_plan = planDailyRunShards(pack);
    const scaffold = buildAnalysisScaffold(briefing);
    scaffold.context_fingerprint = context.fingerprint;

    const snapDir = join(caseRoot, "r4-daily-snaps");
    mkdirSync(snapDir, { recursive: true });
    const runtimePaths = {
      agentBrief: join(snapDir, "agent-brief.json"),
      analysisInput: join(snapDir, "analysis-input.json"),
      analysisScaffold: join(snapDir, "analysis-scaffold.json"),
      analysisContext: join(snapDir, "analysis-context.json"),
      analysisContextPages: join(snapDir, "analysis-context-pages.json"),
    };
    writeFileSync(runtimePaths.agentBrief, JSON.stringify(briefing));
    writeFileSync(runtimePaths.analysisInput, JSON.stringify(pack));
    writeFileSync(runtimePaths.analysisScaffold, JSON.stringify(scaffold));
    writeFileSync(runtimePaths.analysisContext, JSON.stringify(context));
    writeFileSync(runtimePaths.analysisContextPages, JSON.stringify(pages));

    withCallerEnv("desktop-agent-handoff", () => {
      const readRes = readDailyAnalysisInput({
        db,
        input: { run_id: runId, report_date: reportDate, section: "handoff", max_bytes: 32768 },
        principal,
        signer,
        runContext: { briefing, accountNamespace: "me@example.com" },
        runtimePaths,
        measure: (v) => Buffer.byteLength(JSON.stringify(v), "utf8"),
      });
      const header = readRes.records.find((r) => r.kind === "header");
      const mailRecords = readRes.records.filter((r) => r.kind === "email");
      assert.deepEqual(mailRecords.map((r) => r.email.subject), ["Standalone clean mail"]);
      assert.deepEqual(header.context.local_knowledge.map((k) => k.entry_id), [keCleanId]);
      assert.deepEqual(header.context.hindsight.map((k) => k.entry_id), [keHsCleanId]);

      const lkPage = readDailyContextPage({
        context,
        pages,
        input: { run_id: runId, section: "local_knowledge" },
        principal,
        signer,
        briefing,
        db,
      });
      assert.deepEqual(lkPage.items.map((k) => k.entry_id), [keCleanId]);
    });

    // R4-M05: draft-service blocks reply_to_api_mid targeting spam even with explicit subject,
    // and blocks attaching a registered spam rs_<id> resource (SPAM_BLOCKED, 403).
    const spamResId = newPublicId("rs");
    const fakeHash = "a".repeat(64);
    db.prepare(`
      INSERT INTO workspace_resources (
        resource_id, version, kind, storage_class, object_hash, object_key,
        media_type, size_bytes, display_name, sensitivity, availability, lifecycle_state,
        created_at, updated_at
      ) VALUES (?, 1, 'attachment', 'object', ?, 'aa/r4spam', 'application/pdf', 12, 'spam-doc.pdf', 'normal', 'available', 'active', ?, ?)
    `).run(spamResId, fakeHash, nowIso, nowIso);
    db.prepare("UPDATE attachments SET resource_id = ? WHERE id = 9421").run(spamResId);

    const draftSvc = createMailDraftService({ db });
    await withCallerEnvAsync("desktop-agent-handoff", async () => {
      await assert.rejects(
        () => draftSvc.createDraft({
          request_id: "req_r4_m05_reply_01",
          actor: "agent",
          to: ["colleague@example.com"],
          subject: "Explicit reply subject",
          html_body: "<p>Reply attempt</p>",
          mode: "reply",
          reply_to_api_mid: "2:mixed_spam_942",
        }),
        (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
      );
      await assert.rejects(
        () => draftSvc.createDraft({
          request_id: "req_r4_m05_att_01",
          actor: "agent",
          to: ["colleague@example.com"],
          subject: "Clean subject with spam att",
          html_body: "<p>Attachment attempt</p>",
          mode: "new",
          attachments: [spamResId],
        }),
        (err) => err.code === "SPAM_BLOCKED" && err.status === 403,
      );
    });

    // R5-B01: rawInput.changes map entries inspect move_path/movePath, forbidden targets, and patch keys
    const workDirR5 = join(caseRoot, "r5-work");
    mkdirSync(workDirR5, { recursive: true });
    const outsideTargetR5 = join(dirname(workDirR5), "outside-r5-b01.txt");
    for (const changesMap of [
      { "inside.txt": { type: "update", move_path: outsideTargetR5 } },
      { "inside.txt": { type: "update", movePath: outsideTargetR5 } },
      { "inside.txt": { type: "update", move_path: "zy-mail.cmd" } },
      { "inside.txt": { type: "update", unified_diff: `--- a/inside.txt\n+++ b/${outsideTargetR5}\n@@ -1 +1 @@\n-a\n+b\n` } },
      { "inside.txt": { type: "update", patch: "not-a-valid-header" } },
      { "inside.txt": "not-a-plain-object" },
    ]) {
      const perm = classifyToolCallPermission({
        toolCall: { kind: "edit", rawInput: { changes: changesMap } },
        sessionCwd: workDirR5,
        attachmentRoot,
        db,
        platform: "win32",
      });
      assert.equal(perm.level, "L3", `Expected L3 for changes map ${JSON.stringify(changesMap)}`);
    }
    const permArrPatch = classifyToolCallPermission({
      toolCall: {
        kind: "edit",
        rawInput: {
          files: [{
            path: join(workDirR5, "inside.txt"),
            unified_diff: `--- a/inside.txt\n+++ b/${outsideTargetR5}\n@@ -1 +1 @@\n-a\n+b\n`,
          }],
        },
      },
      sessionCwd: workDirR5,
      attachmentRoot,
      db,
    });
    assert.equal(permArrPatch.level, "L3");

    // R5-M01: nested toolCall.content blocks inspect resource_link / resource URIs and fail closed when missing
    const outsideUriR5 = pathToFileURL(outsideTargetR5).href;
    for (const contentBlock of [
      { type: "content", content: { type: "resource_link", uri: outsideUriR5 } },
      { type: "resource", resource: { uri: outsideUriR5 } },
      { type: "content", content: { type: "resource", resource: { uri: outsideUriR5 } } },
      { type: "resource_link" },
      { type: "resource", resource: {} },
    ]) {
      const perm = classifyToolCallPermission({
        toolCall: { kind: "read", content: [contentBlock] },
        sessionCwd: workDirR5,
        attachmentRoot,
        db,
      });
      assert.equal(perm.level, "L3", `Expected L3 for content block ${JSON.stringify(contentBlock)}`);
    }
    const cyclicBlock = { type: "content" };
    cyclicBlock.content = cyclicBlock;
    assert.equal(
      classifyToolCallPermission({
        toolCall: { kind: "read", content: [cyclicBlock] },
        sessionCwd: workDirR5,
        attachmentRoot,
        db,
      }).level,
      "L3",
    );

    // R5-M02: remote_id check is scoped to parent email (no false positive from unrelated spam email)
    insertEmail(db, { id: 980, apiMid: "mid_r5_980", messageId: "<msg-r5-980@example.com>", threadId: "th_r5_m02_clean", subject: "R5-M02 clean" });
    insertEmail(db, { id: 981, apiMid: "mid_r5_981", messageId: "<msg-r5-981@example.com>", threadId: "th_r5_m02_spam", subject: "R5-M02 spam" });
    insertTriage(db, { emailId: 981, state: "spam" });
    insertAttachment(db, { id: 9801, emailId: 980, filename: "clean.txt", remoteId: "1" });
    insertAttachment(db, { id: 9811, emailId: 981, filename: "spam.txt", remoteId: "1" });
    assert.equal(
      isKnowledgeSourceSpam(db, {
        source_version_id: "sv_r5_m02_clean_eid",
        source_kind: "attachment",
        locator: { remote_id: "1", email_id: 980 },
      }),
      false,
    );
    assert.equal(
      isKnowledgeSourceSpam(db, {
        source_version_id: "sv_r5_m02_clean_mid",
        source_kind: "attachment",
        locator: { remote_id: "1", message_id: "<msg-r5-980@example.com>" },
      }),
      false,
    );
    assert.equal(
      isKnowledgeSourceSpam(db, {
        source_version_id: "sv_r5_m02_unscoped",
        source_kind: "attachment",
        locator: { remote_id: "1" },
      }),
      false,
    );
    assert.equal(
      isKnowledgeSourceSpam(db, {
        source_version_id: "sv_r5_m02_spam_eid",
        source_kind: "attachment",
        locator: { remote_id: "1", email_id: 981 },
      }),
      true,
    );

    // R5-M03: readDailyContextPage keeps raw offset space so page 2 does not skip clean items
    const taskItemsR5 = [];
    for (let i = 0; i < 3; i += 1) {
      taskItemsR5.push({ id: `s${i}`, email_id: 981, title: `Spam task ${i}` });
    }
    for (let i = 0; i < 15; i += 1) {
      taskItemsR5.push({ id: `c${i}`, email_id: 980, title: `Clean task ${i}` });
    }
    const lkItemsR5 = [];
    for (let i = 0; i < 2; i += 1) {
      lkItemsR5.push({ entry_id: keSpamCurrId, title: `Spam lk ${i}` });
    }
    for (let i = 0; i < 8; i += 1) {
      lkItemsR5.push({ entry_id: keCleanId, title: `Clean lk ${i}` });
    }
    const ctxR5 = await prepareDailyAnalysisContext({
      briefing,
      principal,
      signer,
      local: {
        tasks: async () => ({ items: taskItemsR5, complete: true }),
        knowledge: async () => ({ items: lkItemsR5, complete: true }),
      },
    });
    withCallerEnv("desktop-agent-handoff", () => {
      const page2Tasks = readDailyContextPage({
        context: ctxR5,
        pages: ctxR5.pages,
        input: { run_id: runId, section: "tasks", cursor: ctxR5.next_refs.tasks },
        principal,
        signer,
        briefing,
        db,
      });
      assert.deepEqual(
        page2Tasks.items.map((t) => t.id),
        ["c9", "c10", "c11", "c12", "c13", "c14"],
      );
      assert.equal(page2Tasks.next_cursor, null);

      const page1Tasks = readDailyContextPage({
        context: ctxR5,
        pages: ctxR5.pages,
        input: { run_id: runId, section: "tasks" },
        principal,
        signer,
        briefing,
        db,
      });
      assert.equal(page1Tasks.items.length, 12);
      assert.equal(page1Tasks.items[0].id, "c0");
      assert.equal(page1Tasks.items[11].id, "c11");
      assert.ok(page1Tasks.next_cursor);
      const page2FromPage1 = readDailyContextPage({
        context: ctxR5,
        pages: ctxR5.pages,
        input: { run_id: runId, section: "tasks", cursor: page1Tasks.next_cursor },
        principal,
        signer,
        briefing,
        db,
      });
      assert.deepEqual(page2FromPage1.items.map((t) => t.id), ["c12", "c13", "c14"]);
      assert.equal(page2FromPage1.next_cursor, null);

      const page2Lk = readDailyContextPage({
        context: ctxR5,
        pages: ctxR5.pages,
        input: { run_id: runId, section: "local_knowledge", cursor: ctxR5.next_refs.local_knowledge },
        principal,
        signer,
        briefing,
        db,
      });
      assert.deepEqual(
        page2Lk.items.map((k) => k.title),
        ["Clean lk 4", "Clean lk 5", "Clean lk 6", "Clean lk 7"],
      );
      assert.equal(page2Lk.next_cursor, null);
    });

    // R5-M04: topic show (contexts.get) and context pack report spam-filtered knowledge counts consistently
    const keR5CleanId = newPublicId("ke");
    const krR5CleanId = newPublicId("kr");
    const keR5SpamId = newPublicId("ke");
    const krR5SpamId = newPublicId("kr");
    db.transaction(() => {
      insertEntry.run(keR5CleanId, krR5CleanId, 1, nowIso, nowIso);
      insertRev.run(krR5CleanId, keR5CleanId, 1, null, "create", "R5 clean entry", "Clean claim", makeDoc("Clean doc"), makeCitations("ks_r4_clean"), "ch_r5_clean_1", "rh_r5_clean_1", nowIso);
      insertEntry.run(keR5SpamId, krR5SpamId, 1, nowIso, nowIso);
      insertRev.run(krR5SpamId, keR5SpamId, 1, null, "create", "R5 spam entry", "Spam claim", makeDoc("Spam doc"), makeCitations("ks_r4_spam_mid"), "ch_r5_spam_1", "rh_r5_spam_1", nowIso);
    })();
    const topicR5 = withCallerEnv(undefined, () => ctxSvc.create({
      request_id: "req_r5_m04_ctx_01",
      actor: "tester",
      kind: "topic",
      title: "R5-M04 topic",
    }));
    withCallerEnv(undefined, () => {
      ctxSvc.link({
        context_id: topicR5.context.context_id,
        request_id: "req_r5_m04_link_k1",
        actor: "tester",
        expected_version: 1,
        target: { type: "knowledge", id: keR5CleanId },
      });
      ctxSvc.link({
        context_id: topicR5.context.context_id,
        request_id: "req_r5_m04_link_k2",
        actor: "tester",
        expected_version: 2,
        target: { type: "knowledge", id: keR5SpamId },
      });
    });

    const agentContextSvcR5 = createAgentContextService({ db, attachmentRoot });
    const packSvcR5 = createContextPackService({
      db,
      agentContextService: agentContextSvcR5,
      situationService: sitSvc,
      readService: readSvc,
      contextService: ctxSvc,
    });
    withCallerEnv("desktop-agent-handoff", () => {
      const shown = ctxSvc.get({ context_id: topicR5.context.context_id });
      assert.equal(shown.context.knowledge_count, 1);
      assert.equal(shown.detail.linked_knowledge.total_count, 1);
      assert.equal(shown.detail.linked_knowledge.truncated, false);
      assert.equal(ctxSvc.list({ kind: "topic" }).find((c) => c.context_id === topicR5.context.context_id).knowledge_count, 1);

      const packRes = packSvcR5.getContextPack({ context_id: topicR5.context.context_id });
      assert.equal(packRes.context.context.knowledge_count, 1);
      assert.equal(packRes.context.linked_knowledge_total_count, 1);
      assert.equal(packRes.context.linked_knowledge_truncated, false);
    });
  });
});
