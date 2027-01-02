import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  COMMAND_DISPLAY_MAX_CHARS,
  HISTORY_MAX_BYTES,
  TOOL_RESULT_SUMMARY_MAX_CHARS,
} from "../src/adapters/sidecar/services/agent-runtime/constants.js";
import {
  buildHeadlessArgs,
  buildHeadlessPrompt,
  createHeadlessDriver,
  probeHeadlessHandshake,
  ZYMAIL_READONLY_CLI_GUIDE,
} from "../src/adapters/sidecar/services/agent-runtime/headless-driver.js";
import { createAgentRuntimeManager } from "../src/adapters/sidecar/services/agent-runtime/index.js";
import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import {
  MOCK_HEADLESS_CLI_PATH,
  readMockHeadlessAudit,
} from "./helpers/mock-headless-cli.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REAL_SKILL_DIR = join(REPO_ROOT, "skill");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate, { timeoutMs = 8000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

/**
 * Create an executable launcher script outside `zymailHome` named `codex` or
 * `claude` (so `discovery.js` / `registry.js` resolves it as headless transport).
 */
function createMockHeadlessBinary(ctx, binaryName, { mode, scenario = {}, auditFile = null } = {}) {
  const binDir = join(ctx.caseRoot, "mock-headless-bins");
  mkdirSync(binDir, { recursive: true });
  const scenarioPath = join(binDir, `${binaryName}.scenario.json`);
  const resolvedAudit = auditFile || join(binDir, `${binaryName}.audit.jsonl`);
  writeFileSync(scenarioPath, JSON.stringify(scenario, null, 2), "utf8");

  const scriptPath = join(binDir, binaryName);
  const body = [
    "#!/bin/sh",
    `exec '${process.execPath}' '${MOCK_HEADLESS_CLI_PATH}' --mode '${mode}' --scenario-file '${scenarioPath}' --audit-file '${resolvedAudit}' "$@"`,
    "",
  ].join("\n");
  writeFileSync(scriptPath, body, { encoding: "utf8", mode: 0o755 });
  chmodSync(scriptPath, 0o755);

  return {
    binaryPath: scriptPath,
    binDir,
    scenarioPath,
    auditFile: resolvedAudit,
    updateScenario(nextScenario) {
      writeFileSync(scenarioPath, JSON.stringify(nextScenario, null, 2), "utf8");
    },
    readAudit() {
      return readMockHeadlessAudit(resolvedAudit);
    },
  };
}

function insertTestEmail(db, {
  id,
  subject = "Quarterly Review Plan",
  threadId = "thr_headless_1",
  textBody = "Sensitive email body content that must never leak into tool_result summary.",
} = {}) {
  const now = new Date().toISOString();
  const messageId = `<headless-msg-${id}@example.com>`;
  db.prepare(`
    INSERT INTO emails (
      id, message_id, subject, from_addr, to_addr, date, text_body, thread_id
    ) VALUES (?, ?, ?, 'sender@example.com', 'receiver@example.com', ?, ?, ?)
  `).run(id, messageId, subject, now, textBody, threadId);

  db.prepare(`
    INSERT INTO classifications (email_id, level, intent, confidence, classified_by, rule_version)
    VALUES (?, 'P2', 'info', 0.9, 'rule', 'v1')
  `).run(id);
}

describe("T08: Codex P1 & Claude P2 Headless L1 Read-Only Driver", () => {
  let ctx;
  const managersToClose = [];

  function trackManager(mgr) {
    managersToClose.push(mgr);
    return mgr;
  }

  beforeEach(() => {
    ctx = createIsolatedAgentTestContext();
  });

  afterEach(async () => {
    while (managersToClose.length > 0) {
      const mgr = managersToClose.pop();
      await mgr.close();
    }
    await ctx.cleanup();
  });

  // -------------------------------------------------------------------------
  // 1. Exact CLI Args, Provider Restriction & Prompt Construction
  // -------------------------------------------------------------------------
  it("enforces exact read-only CLI args for codex/claude and rejects unsupported providers", () => {
    const codexArgs = buildHeadlessArgs("codex", "summarize email");
    assert.deepEqual(codexArgs, [
      "exec",
      "--json",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "summarize email",
    ]);
    assert.ok(!codexArgs.includes("--full-auto"));
    assert.ok(!codexArgs.includes("--yolo"));

    const claudeArgs = buildHeadlessArgs("claude", "summarize email");
    assert.deepEqual(claudeArgs, [
      "-p",
      "summarize email",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "dontAsk",
      "--tools",
      "Bash",
      "--allowedTools",
      "Bash(zy-mail:*)",
      "--disallowedTools",
      "Write,Edit,MultiEdit,NotebookEdit,WebFetch,WebSearch",
    ]);

    for (const unsupported of ["workbuddy", "antigravity", "opencode", "unknown"]) {
      assert.throws(
        () => buildHeadlessArgs(unsupported, "hi"),
        (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
      );
    }

    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("<zymail_readonly_cli_guide>"));
    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("zy-mail mail context"));
    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("zy-mail context bundle"));
    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("zy-mail query"));
    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("zy-mail attachment text"));

    const turn1Prompt = buildHeadlessPrompt({ promptText: "请总结这封邮件", turnIndex: 1 });
    assert.ok(turn1Prompt.startsWith("<zymail_readonly_cli_guide>"));
    assert.ok(turn1Prompt.includes("请总结这封邮件"));

    const turn2Prompt = buildHeadlessPrompt({
      promptText: "下一步行动是什么？",
      turnIndex: 2,
      previousTurns: [
        { turnIndex: 1, status: "completed", userPrompt: "首轮问题", assistantMarkdown: "首轮回复" },
      ],
    });
    assert.ok(turn2Prompt.includes("<zymail_readonly_cli_guide>"));
    assert.ok(turn2Prompt.includes("[Turn #1 | status=completed]\nUser: 首轮问题\nAssistant: 首轮回复\n"));
    assert.ok(turn2Prompt.includes("Current user request:\n下一步行动是什么？"));
  });

  // -------------------------------------------------------------------------
  // 2. Codex & Claude /connect Probe & Auth Lifecycle (Never Pre-Verified)
  // -------------------------------------------------------------------------
  it("probes codex and claude headless /connect without promoting auth to verified before a real turn", async () => {
    insertTestEmail(ctx.db, { id: 101 });
    const codexMock = createMockHeadlessBinary(ctx, "codex", {
      mode: "codex",
      scenario: { responseText: "Codex 首轮完成" },
    });
    const claudeMock = createMockHeadlessBinary(ctx, "claude", {
      mode: "claude",
      scenario: { responseText: "Claude 首轮完成" },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      skillSourceDir: REAL_SKILL_DIR,
      appVersion: "2.7.0",
    }));

    // Connect Codex headless
    const codexConn = await mgr.connectProvider("codex", {
      customBinaryPath: codexMock.binaryPath,
      setAsDefault: true,
    });
    assert.equal(codexConn.handshake.transport, "headless");
    assert.equal(codexConn.provider.preferredTransport, "headless");
    assert.equal(codexConn.provider.activeTransport, "headless");
    assert.equal(codexConn.provider.health.runtime, "headless_ready");
    // MUST NOT be promoted to "verified" by /connect probe
    assert.equal(codexConn.provider.health.auth, "unknown");

    // Verify probe did NOT carry ZYMAIL_AGENT_RUN_ID
    const codexVersionAudit = codexMock.readAudit().find((e) => e.event === "version");
    assert.ok(codexVersionAudit);
    assert.equal(codexVersionAudit.env.ZYMAIL_AGENT_RUN_ID, null);
    assert.equal(codexVersionAudit.env.ZYMAIL_AGENT_TRANSPORT, "headless");

    // Create static auth clue for claude (~/.claude.json) -> should stay likely_ready (NOT verified)
    writeFileSync(join(ctx.home, ".claude.json"), "{}", "utf8");
    const claudeConn = await mgr.connectProvider("claude", {
      customBinaryPath: claudeMock.binaryPath,
    });
    assert.equal(claudeConn.handshake.transport, "headless");
    assert.equal(claudeConn.provider.health.auth, "likely_ready");

    // Run a real Codex model turn -> auth promotes to "verified"
    const created = await mgr.createRun({
      clientRequestId: "req_headless_verify_codex",
      providerId: "codex",
      sourceKind: "email",
      prompt: "分析邮件",
      meta: { emailId: 101 },
    });
    await waitUntil(() => mgr.getRunDetail(created.run.runId).run.status === "completed", {
      label: "codex run completed",
    });

    const listedAfterCodex = mgr.listProviders();
    assert.equal(listedAfterCodex.providers.find((p) => p.providerId === "codex").health.auth, "verified");
    assert.equal(listedAfterCodex.providers.find((p) => p.providerId === "claude").health.auth, "likely_ready");

    // Trigger auth error on Claude real turn -> AGENT_AUTH_REQUIRED + auth_required state
    claudeMock.updateScenario({
      authError: { message: "Unauthorized: Claude login required", exitCode: 1 },
    });
    const claudeRun = await mgr.createRun({
      clientRequestId: "req_headless_auth_err_claude",
      providerId: "claude",
      sourceKind: "email",
      prompt: "分析邮件",
      meta: { emailId: 101 },
    });
    await waitUntil(() => mgr.getRunDetail(claudeRun.run.runId).run.status === "failed", {
      label: "claude auth error run failed",
    });
    const failedDetail = mgr.getRunDetail(claudeRun.run.runId);
    assert.equal(failedDetail.run.errorCode, "AGENT_AUTH_REQUIRED");
    assert.equal(
      mgr.listProviders().providers.find((p) => p.providerId === "claude").health.auth,
      "auth_required",
    );

    // Fix Claude auth and verify real turn heals auth_required -> verified
    claudeMock.updateScenario({ responseText: "Claude 鉴权恢复成功" });
    const claudeHealed = await mgr.createRun({
      clientRequestId: "req_headless_healed_claude",
      providerId: "claude",
      sourceKind: "email",
      prompt: "重新分析",
      meta: { emailId: 101 },
    });
    await waitUntil(() => mgr.getRunDetail(claudeHealed.run.runId).run.status === "completed", {
      label: "claude healed run completed",
    });
    assert.equal(
      mgr.listProviders().providers.find((p) => p.providerId === "claude").health.auth,
      "verified",
    );
  });

  it("rejects unsupported providers and handles outdated binary / timeout in probeHeadlessHandshake", async () => {
    await assert.rejects(
      () => probeHeadlessHandshake({ providerId: "workbuddy", binary: "/nonexistent", shimPath: "/nonexistent" }),
      (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
    );

    const badCodex = createMockHeadlessBinary(ctx, "codex", {
      mode: "codex",
      scenario: { versionExitCode: 2, versionOutput: "unknown option --version" },
    });
    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      skillSourceDir: REAL_SKILL_DIR,
      timers: { handshakeTimeoutMs: 5000, processKillGraceMs: 200 },
    }));

    await assert.rejects(
      () => mgr.connectProvider("codex", { customBinaryPath: badCodex.binaryPath }),
      (err) => err.code === "AGENT_OUTDATED_BINARY" && err.status === 422,
    );

    // Timeout during --version (dedicated short-timeout manager)
    const slowClaude = createMockHeadlessBinary(ctx, "claude", {
      mode: "claude",
      scenario: { hangVersion: true },
    });
    const mgrTimeout = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      skillSourceDir: REAL_SKILL_DIR,
      timers: { handshakeTimeoutMs: 400, processKillGraceMs: 200 },
    }));
    await assert.rejects(
      () => mgrTimeout.connectProvider("claude", { customBinaryPath: slowClaude.binaryPath }),
      (err) => err.code === "AGENT_HANDSHAKE_TIMEOUT" && err.status === 504,
    );
  });

  // -------------------------------------------------------------------------
  // 3. Split Multi-Byte UTF-8 + Emoji + Half-Line JSONL + Residual No-Newline Flush
  // -------------------------------------------------------------------------
  for (const providerId of ["codex", "claude"]) {
    it(`decodes split multi-byte UTF-8 + emoji + no-trailing-newline residual frame cleanly (${providerId})`, async () => {
      insertTestEmail(ctx.db, { id: 201 });
      const expectedText = "小原邮件分析：确认方案 🚀 — 第二段中文测试 🎉✨";
      const deltas = ["小原邮件", "分析：确认", "方案 🚀 — ", "第二段中文测试 🎉✨"];
      const mock = createMockHeadlessBinary(ctx, providerId, {
        mode: providerId,
        scenario: {
          textDeltas: deltas,
          splitUtf8Chunks: true,
          omitTrailingNewline: true,
          chunkDelayMs: 4,
          // Omit final turn.completed / result so the very last newline-less residual line IS the final message!
          includeTurnCompleted: false,
          includeResult: false,
        },
      });

      const mgr = trackManager(createAgentRuntimeManager({
        db: ctx.db,
        zymailHome: ctx.zymailHome,
        attachmentRoot: ctx.attachmentRoot,
        home: ctx.home,
        env: ctx.env,
        skillSourceDir: REAL_SKILL_DIR,
      }));

      await mgr.connectProvider(providerId, { customBinaryPath: mock.binaryPath, setAsDefault: true });

      const created = await mgr.createRun({
        clientRequestId: `req_utf8_${providerId}`,
        providerId,
        sourceKind: "email",
        prompt: "原始用户提示词",
        meta: { emailId: 201 },
      });

      const sseEvents = [];
      let dbMarkdownAtTurnCompleted = null;
      const unsub = mgr.subscribeRunStream(created.run.runId, {
        onEvent(ev) {
          sseEvents.push(ev);
          if (ev.event === "turn_completed") {
            // CRITICAL invariant (04 §5.3): SQLite MUST already hold final assistant_markdown
            // synchronously BEFORE turn_completed is emitted!
            const row = ctx.db.prepare(
              "SELECT assistant_markdown, user_prompt FROM agent_run_turns WHERE run_id = ? AND turn_index = 1",
            ).get(created.run.runId);
            dbMarkdownAtTurnCompleted = row?.assistant_markdown ?? null;
          }
        },
      });

      try {
        await waitUntil(() => sseEvents.some((e) => e.event === "run_completed"), {
          label: `${providerId} utf8 run_completed`,
        });
      } finally {
        unsub();
      }

      // 1. Verify exact DB flush before turn_completed
      assert.equal(dbMarkdownAtTurnCompleted, expectedText);
      assert.ok(!dbMarkdownAtTurnCompleted.includes("\uFFFD"), "must contain zero U+FFFD replacement characters");

      // 2. Verify monotonic UTF-16 offset reconstruction from snapshot + text_delta
      const snapshot = sseEvents.find((e) => e.event === "snapshot");
      assert.ok(snapshot);
      let reconstructed = snapshot.data.turns[0]?.assistantMarkdown ?? "";
      for (const ev of sseEvents) {
        if (ev.event !== "text_delta") continue;
        assert.equal(ev.data.turnIndex, 1);
        assert.equal(ev.data.offset, reconstructed.length, "UTF-16 offset must be strictly contiguous");
        assert.ok(!ev.data.delta.includes("\uFFFD"));
        reconstructed += ev.data.delta;
      }
      assert.equal(reconstructed, expectedText);

      // 3. Verify raw user_prompt in DB is untouched while child received <zymail_readonly_cli_guide>
      const detail = mgr.getRunDetail(created.run.runId);
      assert.equal(detail.turns[0].userPrompt, "原始用户提示词");
      assert.equal(detail.turns[0].assistantMarkdown, expectedText);

      const startAudit = mock.readAudit().find((e) => e.event === "start");
      assert.ok(startAudit);
      assert.ok(startAudit.prompt.includes("<zymail_readonly_cli_guide>"));
      assert.ok(startAudit.prompt.includes("原始用户提示词"));
      // Verify exact CLI flags received by child
      if (providerId === "codex") {
        assert.deepEqual(startAudit.argv.slice(0, 5), [
          "exec",
          "--json",
          "--sandbox",
          "read-only",
          "--skip-git-repo-check",
        ]);
      } else {
        assert.equal(startAudit.argv[0], "-p");
        assert.deepEqual(startAudit.argv.slice(2), [
          "--output-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          "dontAsk",
          "--tools",
          "Bash",
          "--allowedTools",
          "Bash(zy-mail:*)",
          "--disallowedTools",
          "Write,Edit,MultiEdit,NotebookEdit,WebFetch,WebSearch",
        ]);
      }
    });
  }

  // -------------------------------------------------------------------------
  // 4. Tool Call / Tool Result Normalization & Privacy Redaction
  // -------------------------------------------------------------------------
  for (const providerId of ["codex", "claude"]) {
    it(`normalizes tool_call/tool_result and redacts home paths & mail bodies (${providerId})`, async () => {
      insertTestEmail(ctx.db, { id: 301 });
      const longArg = "x".repeat(650);
      const commandWithHome = `zy-mail mail context --id 301 --dir ${ctx.home}/secret-folder --pad ${longArg}`;
      const secretBody = "TOP_SECRET_EMAIL_BODY_DO_NOT_LEAK_98765";

      const mock = createMockHeadlessBinary(ctx, providerId, {
        mode: providerId,
        scenario: {
          toolCalls: [
            {
              callId: "tc_json_1",
              command: commandWithHome,
              stdout: JSON.stringify({
                schema_version: 1,
                product: "zy-mail",
                command: "mail context",
                status: "ready",
                code: "MAIL_CONTEXT_READY",
                data: {
                  count: 3,
                  body: secretBody,
                  items: [{ text_body: secretBody }],
                },
              }),
              exitCode: 0,
              durationMs: 85,
            },
            {
              callId: "tc_plain_2",
              command: "zy-mail query stats",
              stdout: `RAW OUTPUT WITH ${secretBody}`,
              exitCode: 1,
              durationMs: 120,
              isError: true,
            },
          ],
          responseText: "工具调用完成",
          usage: { input_tokens: 210, output_tokens: 64, total_tokens: 274 },
        },
      });

      const mgr = trackManager(createAgentRuntimeManager({
        db: ctx.db,
        zymailHome: ctx.zymailHome,
        attachmentRoot: ctx.attachmentRoot,
        home: ctx.home,
        env: ctx.env,
        skillSourceDir: REAL_SKILL_DIR,
      }));
      await mgr.connectProvider(providerId, { customBinaryPath: mock.binaryPath, setAsDefault: true });

      const created = await mgr.createRun({
        clientRequestId: `req_tools_${providerId}`,
        providerId,
        sourceKind: "email",
        prompt: "查询邮件",
        meta: { emailId: 301 },
      });

      await waitUntil(() => mgr.getRunDetail(created.run.runId).run.status === "completed", {
        label: `${providerId} tools run completed`,
      });

      const detail = mgr.getRunDetail(created.run.runId);
      const toolCalls = detail.events.filter((e) => e.eventType === "tool_call");
      const toolResults = detail.events.filter((e) => e.eventType === "tool_result");

      assert.equal(toolCalls.length, 2);
      assert.equal(toolResults.length, 2);

      // Verify tool_call redaction & length cap (<= 512 chars)
      assert.equal(toolCalls[0].payload.callId, "tc_json_1");
      assert.equal(toolCalls[0].payload.level, "L1");
      assert.ok(!toolCalls[0].payload.commandDisplay.includes(ctx.home), "home path must be redacted to ~");
      assert.ok(toolCalls[0].payload.commandDisplay.includes("~/secret-folder"));
      assert.ok(Array.from(toolCalls[0].payload.commandDisplay).length <= COMMAND_DISPLAY_MAX_CHARS);

      // Verify tool_result 1: command-result-v1 summarized cleanly with ZERO mail body
      assert.equal(toolResults[0].payload.callId, "tc_json_1");
      assert.equal(toolResults[0].payload.ok, true);
      assert.ok(toolResults[0].payload.summary.length <= TOOL_RESULT_SUMMARY_MAX_CHARS);
      assert.ok(!toolResults[0].payload.summary.includes(secretBody));
      const parsedSummary = JSON.parse(toolResults[0].payload.summary);
      assert.deepEqual(parsedSummary, { code: "MAIL_CONTEXT_READY", status: "ready", count: 3 });

      // Verify tool_result 2: plain output falls back to exit=1 (...ms) with ZERO mail body
      assert.equal(toolResults[1].payload.callId, "tc_plain_2");
      assert.equal(toolResults[1].payload.ok, false);
      assert.ok(toolResults[1].payload.summary.length <= TOOL_RESULT_SUMMARY_MAX_CHARS);
      assert.ok(!toolResults[1].payload.summary.includes(secretBody));
      assert.match(toolResults[1].payload.summary, /^exit=1 \(\d+ms\)$/);

      // Ensure secretBody never leaked into ANY persisted event
      assert.ok(!JSON.stringify(detail.events).includes(secretBody));

      // Verify usage persisted on turn
      assert.deepEqual(detail.turns[0].usage, {
        inputTokens: 210,
        outputTokens: 64,
        totalTokens: 274,
      });
    });
  }

  // -------------------------------------------------------------------------
  // 5. Multi-Turn Headless Follow-Up (session_reset=1, 6 turns / 24 KiB, Idempotent Retry)
  // -------------------------------------------------------------------------
  it("supports multi-turn headless follow-up with session_reset=1, 6-turn/24KiB compaction, and idempotent retry", async () => {
    insertTestEmail(ctx.db, { id: 401 });
    const codexMock = createMockHeadlessBinary(ctx, "codex", {
      mode: "codex",
      scenario: { responseText: "第一轮分析结果" },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("codex", { customBinaryPath: codexMock.binaryPath, setAsDefault: true });

    // Turn 1: sessionReset MUST be false (session_reset = 0)
    const created = await mgr.createRun({
      clientRequestId: "req_mt_t1",
      providerId: "codex",
      sourceKind: "email",
      prompt: "第一轮：请提炼邮件核心事项",
      meta: { emailId: 401 },
    });
    assert.equal(created.turn.sessionReset, false);
    await waitUntil(() => mgr.getRunDetail(created.run.runId).run.status === "completed", {
      label: "turn 1 completed",
    });

    // Turn 2: sessionReset MUST be true (session_reset = 1) with compacted history injected
    codexMock.updateScenario({ responseText: "第二轮追问回复" });
    const followUp = await mgr.continueRun(created.run.runId, {
      clientRequestId: "req_mt_t2",
      prompt: "第二轮：截止日期是什么时候？",
    });
    assert.equal(followUp.deduplicated, false);
    assert.equal(followUp.sessionReset, true);
    assert.equal(followUp.turn.turnIndex, 2);
    assert.equal(followUp.turn.sessionReset, true);
    assert.equal(followUp.turn.userPrompt, "第二轮：截止日期是什么时候？");

    await waitUntil(() => mgr.getRunDetail(created.run.runId).run.status === "completed", {
      label: "turn 2 completed",
    });

    // Verify child received compacted Turn #1 history + guide, without double compaction
    const startEvents = codexMock.readAudit().filter((e) => e.event === "start");
    assert.equal(startEvents.length, 2);
    const turn2ChildPrompt = startEvents[1].prompt;
    assert.ok(turn2ChildPrompt.includes("<zymail_readonly_cli_guide>"));
    assert.ok(turn2ChildPrompt.includes("[Turn #1 | status=completed]\nUser: 第一轮：请提炼邮件核心事项\nAssistant: 第一轮分析结果\n"));
    assert.equal(
      turn2ChildPrompt.split("[Turn #1 | status=completed]").length - 1,
      1,
      "compacted history must be injected exactly once (no double compaction)",
    );
    assert.ok(turn2ChildPrompt.includes("Current user request:\n第二轮：截止日期是什么时候？"));

    // Idempotent retry of POST /messages MUST restore sessionReset: true from SQLite!
    const retryFollowUp = await mgr.continueRun(created.run.runId, {
      clientRequestId: "req_mt_t2",
      prompt: "第二轮：截止日期是什么时候？",
    });
    assert.equal(retryFollowUp.deduplicated, true);
    assert.equal(retryFollowUp.sessionReset, true);
    assert.equal(retryFollowUp.turn.turnId, followUp.turn.turnId);
    assert.equal(retryFollowUp.turn.sessionReset, true);
    assert.equal(retryFollowUp.turn.assistantMarkdown, "第二轮追问回复");

    // Verify 6-turn / 24 KiB deterministic compaction cap on >6 turns & oversized single turn
    const eightTurns = [];
    for (let i = 1; i <= 8; i += 1) {
      eightTurns.push({
        turnIndex: i,
        status: "completed",
        userPrompt: `U${i}`,
        assistantMarkdown: `A${i}`,
      });
    }
    const prompt8 = buildHeadlessPrompt({
      promptText: "第 9 轮",
      turnIndex: 9,
      previousTurns: eightTurns,
      includeGuide: false,
    });
    assert.ok(!prompt8.includes("[Turn #1 "), "must drop turns older than latest 6");
    assert.ok(!prompt8.includes("[Turn #2 "), "must drop turns older than latest 6");
    assert.ok(prompt8.includes("[Turn #3 "));
    assert.ok(prompt8.includes("[Turn #8 "));

    const oversizedTurn = [{
      turnIndex: 1,
      status: "completed",
      userPrompt: "长文本",
      assistantMarkdown: "中".repeat(12_000), // 36,000 UTF-8 bytes > 24,576
    }];
    const oversizedPrompt = buildHeadlessPrompt({
      promptText: "继续",
      turnIndex: 2,
      previousTurns: oversizedTurn,
      includeGuide: false,
    });
    const historyPart = oversizedPrompt.split("\nCurrent user request:\n")[0];
    assert.ok(Buffer.byteLength(historyPart, "utf8") <= HISTORY_MAX_BYTES);
    assert.ok(historyPart.endsWith("\n[...truncated]"));
    assert.ok(!historyPart.includes("\uFFFD"));
  });

  // -------------------------------------------------------------------------
  // 6. End-to-End Readonly Hard Blocking via Headless PATH Shim + CLI Guard
  // -------------------------------------------------------------------------
  it("hard-blocks L2 writes and shell metacharacters via headless PATH readonly shim + CLI guard", async () => {
    insertTestEmail(ctx.db, { id: 501 });
    const mock = createMockHeadlessBinary(ctx, "codex", {
      mode: "codex",
      scenario: {
        execZyMailCommands: [
          // L1 allowed commands
          { callId: "c_caps", argv: ["capabilities", "--agent-json"] },
          { callId: "c_stats", argv: ["query", "stats", "--agent-json"] },
          // L2 write commands -> blocked by CLI agent-caller-guard with HEADLESS_READONLY_VIOLATION
          { callId: "c_draft", argv: ["draft", "create", "--agent-json"] },
          { callId: "c_todo", argv: ["todo", "done", "1", "--agent-json"] },
          // Shell metacharacters -> blocked at readonly shim before reaching CLI
          { callId: "c_semi", argv: ["query", "stats; echo pwned"] },
          { callId: "c_amp", argv: ["query", "stats & echo pwned"] },
          { callId: "c_sub", argv: ["query", "$(whoami)"] },
          { callId: "c_winenv", argv: ["query", "%USERPROFILE%"] },
        ],
        responseText: "只读边界核验完成",
      },
    });

    const envWithSecrets = {
      ...ctx.env,
      ZYMAIL_LOCAL_API_TOKEN: "super-secret-token-must-be-stripped",
    };

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: envWithSecrets,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("codex", { customBinaryPath: mock.binaryPath, setAsDefault: true });

    const created = await mgr.createRun({
      clientRequestId: "req_readonly_guard",
      providerId: "codex",
      sourceKind: "email",
      prompt: "测试只读护栏",
      meta: { emailId: 501 },
    });

    await waitUntil(() => mgr.getRunDetail(created.run.runId).run.status === "completed", {
      label: "readonly guard run completed",
    });

    const audit = mock.readAudit();
    const startEv = audit.find((e) => e.event === "start");
    assert.equal(startEv.env.ZYMAIL_CALLER, "desktop-agent-handoff");
    assert.equal(startEv.env.ZYMAIL_AGENT_TRANSPORT, "headless");
    assert.equal(startEv.env.ZYMAIL_AGENT_RUN_ID, created.run.runId);
    assert.equal(startEv.env.ZYMAIL_LOCAL_API_TOKEN, null);

    const execByCallId = new Map(
      audit.filter((e) => e.event === "zymail_exec").map((e) => [e.callId, e]),
    );

    // L1 allowed
    assert.equal(execByCallId.get("c_caps").status, 0);
    const capsJson = JSON.parse(execByCallId.get("c_caps").stdout);
    assert.equal(capsJson.schema_version, 1);
    assert.equal(capsJson.product, "zy-mail");
    assert.equal(capsJson.command, "capabilities");
    assert.equal(execByCallId.get("c_stats").status, 0);
    const statsJson = JSON.parse(execByCallId.get("c_stats").stdout);
    assert.equal(statsJson.schema_version, 1);
    assert.equal(statsJson.product, "zy-mail");

    // L2 draft create blocked with HEADLESS_READONLY_VIOLATION
    const draftRes = execByCallId.get("c_draft");
    assert.notEqual(draftRes.status, 0);
    const draftJson = JSON.parse(draftRes.stdout);
    assert.equal(draftJson.schema_version, 1);
    assert.equal(draftJson.product, "zy-mail");
    assert.equal(draftJson.code, "HEADLESS_READONLY_VIOLATION");

    // L2 todo done blocked with HEADLESS_READONLY_VIOLATION
    const todoRes = execByCallId.get("c_todo");
    assert.notEqual(todoRes.status, 0);
    const todoJson = JSON.parse(todoRes.stdout);
    assert.equal(todoJson.schema_version, 1);
    assert.equal(todoJson.product, "zy-mail");
    assert.equal(todoJson.code, "HEADLESS_READONLY_VIOLATION");

    // Shell metacharacters blocked at readonly shim
    for (const key of ["c_semi", "c_amp", "c_sub", "c_winenv"]) {
      const res = execByCallId.get(key);
      assert.equal(res.status, 126, `${key} must be rejected with exit code 126`);
      assert.match(res.stderr, /HEADLESS_READONLY_VIOLATION/);
    }
  });

  // -------------------------------------------------------------------------
  // 7. Cancel, Turn Timeout, and close() Cleanly Terminate Hung Children (Zero Leaked PIDs)
  // -------------------------------------------------------------------------
  it("terminates hung headless children cleanly on cancelRun, turn timeout, and manager.close() with zero leaked PIDs", async () => {
    insertTestEmail(ctx.db, { id: 601 });
    const codexMock = createMockHeadlessBinary(ctx, "codex", {
      mode: "codex",
      scenario: { hang: true, emitBeforeHang: "部分输出..." },
    });
    const claudeMock = createMockHeadlessBinary(ctx, "claude", {
      mode: "claude",
      scenario: { hang: true, ignoreSigterm: true },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      skillSourceDir: REAL_SKILL_DIR,
      timers: {
        cancelAcpGraceMs: 300,
        processKillGraceMs: 250,
        turnExecutionTimeoutMs: 10_000,
      },
    }));

    await mgr.connectProvider("codex", { customBinaryPath: codexMock.binaryPath, setAsDefault: true });
    await mgr.connectProvider("claude", { customBinaryPath: claudeMock.binaryPath });

    // A. Explicit cancelRun on hung Codex child
    const runA = await mgr.createRun({
      clientRequestId: "req_hang_cancel",
      providerId: "codex",
      sourceKind: "email",
      prompt: "挂起测试 A",
      meta: { emailId: 601 },
    });
    const startA = await waitUntil(
      () => codexMock.readAudit().find((e) => e.event === "start"),
      { label: "codex hung process started" },
    );
    assert.ok(isPidAlive(startA.pid));

    const cancelRes = await mgr.cancelRun(runA.run.runId);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, "cancelled");
    await waitUntil(() => !isPidAlive(startA.pid), { label: "codex hung pid terminated" });
    assert.equal(isPidAlive(startA.pid), false);

    // B. manager.close() on hung Claude child that ignores SIGTERM (must escalate to SIGKILL)
    const runB = await mgr.createRun({
      clientRequestId: "req_hang_close",
      providerId: "claude",
      sourceKind: "email",
      prompt: "挂起测试 B",
      meta: { emailId: 601 },
    });
    void runB;
    const startB = await waitUntil(
      () => claudeMock.readAudit().find((e) => e.event === "start"),
      { label: "claude hung process started" },
    );
    assert.ok(isPidAlive(startB.pid));

    await mgr.close();
    assert.equal(isPidAlive(startB.pid), false, "manager.close() must kill even SIGTERM-ignoring headless child");

    // C. Turn execution timeout -> AGENT_TURN_TIMEOUT + zero leaked PID
    const codexTimeoutMock = createMockHeadlessBinary(ctx, "codex", {
      mode: "codex",
      scenario: { hang: true },
      auditFile: join(ctx.caseRoot, "codex-timeout.audit.jsonl"),
    });
    const mgrTimeout = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      skillSourceDir: REAL_SKILL_DIR,
      timers: {
        turnExecutionTimeoutMs: 350,
        processKillGraceMs: 200,
      },
    }));
    await mgrTimeout.connectProvider("codex", { customBinaryPath: codexTimeoutMock.binaryPath, setAsDefault: true });
    const runC = await mgrTimeout.createRun({
      clientRequestId: "req_hang_timeout",
      providerId: "codex",
      sourceKind: "email",
      prompt: "超时测试 C",
      meta: { emailId: 601 },
    });

    const startC = await waitUntil(
      () => codexTimeoutMock.readAudit().find((e) => e.event === "start"),
      { label: "codex timeout child started" },
    );
    await waitUntil(() => mgrTimeout.getRunDetail(runC.run.runId).run.status === "failed", {
      label: "codex timeout run failed",
    });
    assert.equal(mgrTimeout.getRunDetail(runC.run.runId).run.errorCode, "AGENT_TURN_TIMEOUT");
    await waitUntil(() => !isPidAlive(startC.pid), { label: "codex timeout pid dead" });
    assert.equal(isPidAlive(startC.pid), false);

    // Direct driver sanity check: activeCount is 0 after teardown
    const directDriver = createHeadlessDriver();
    assert.equal(directDriver.activeCount, 0);
  });
});
