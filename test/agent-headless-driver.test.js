import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
  writeMockAgentLauncher,
  writeMockNodeInlineLauncher,
} from "./helpers/mock-agent-launcher.js";
import {
  MOCK_HEADLESS_CLI_PATH,
  readMockHeadlessAudit,
} from "./helpers/mock-headless-cli.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REAL_SKILL_DIR = join(REPO_ROOT, "skill");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate, { timeoutMs = 10_000, intervalMs = 20, label = "condition" } = {}) {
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

  const scriptPath = writeMockAgentLauncher(binDir, binaryName, {
    scriptPath: MOCK_HEADLESS_CLI_PATH,
    extraArgs: ["--mode", mode, "--scenario-file", scenarioPath, "--audit-file", resolvedAudit],
  });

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
  it("enforces exact read-only CLI args for codex/claude (stdin prompt delivery) and rejects unsupported providers", () => {
    const codexArgs = buildHeadlessArgs("codex");
    assert.deepEqual(codexArgs, [
      "exec",
      "--json",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-",
    ]);
    assert.ok(!codexArgs.includes("--full-auto"));
    assert.ok(!codexArgs.includes("--yolo"));

    const expectedClaudeAllowedTools = process.platform === "win32"
      ? "Bash(zy-mail *),Bash(zy-mail.cmd *)"
      : "Bash(zy-mail *)";
    const claudeArgs = buildHeadlessArgs("claude");
    assert.deepEqual(claudeArgs, [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "dontAsk",
      "--tools",
      "Bash",
      "--allowedTools",
      expectedClaudeAllowedTools,
      "--disallowedTools",
      "Write,Edit,MultiEdit,NotebookEdit,WebFetch,WebSearch",
    ]);
    assert.ok(!claudeArgs.includes("--include-partial-messages"));

    // Explicit platform-matrix check for R2-M12 (POSIX vs win32 allowedTools syntax)
    const claudePosixArgs = buildHeadlessArgs("claude", { platform: "darwin" });
    assert.equal(claudePosixArgs[claudePosixArgs.indexOf("--allowedTools") + 1], "Bash(zy-mail *)");
    const claudeWinArgs = buildHeadlessArgs("claude", { platform: "win32" });
    assert.equal(
      claudeWinArgs[claudeWinArgs.indexOf("--allowedTools") + 1],
      "Bash(zy-mail *),Bash(zy-mail.cmd *)",
    );

    for (const unsupported of ["workbuddy", "antigravity", "opencode", "unknown"]) {
      assert.throws(
        () => buildHeadlessArgs(unsupported),
        (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
      );
    }

    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("<zymail_readonly_cli_guide>"));
    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("zy-mail mail context --email <emailId> --agent-json"));
    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("zy-mail context bundle --email <emailId> --agent-json"));
    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("zy-mail query"));
    assert.ok(ZYMAIL_READONLY_CLI_GUIDE.includes("zy-mail attachment text --id <attachmentId> --agent-json"));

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
      tmpRoot: ctx.caseRoot,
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
      tmpRoot: ctx.caseRoot,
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
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: { handshakeTimeoutMs: 600, processKillGraceMs: 500 },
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
      // Pass responseText (NOT textDeltas) with includeTurnCompleted/includeResult=false
      // and omitTrailingNewline=true so the ENTIRE assistant message ONLY exists on the
      // very last JSONL line WITHOUT a trailing '\n' (cannot pass false-green if EOF flush is skipped!).
      const mock = createMockHeadlessBinary(ctx, providerId, {
        mode: providerId,
        scenario: {
          responseText: expectedText,
          splitUtf8Chunks: true,
          omitTrailingNewline: true,
          chunkDelayMs: 4,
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
        tmpRoot: ctx.caseRoot,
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

      // 1. Verify exact DB flush before turn_completed (proves EOF residual line was parsed!)
      assert.equal(dbMarkdownAtTurnCompleted, expectedText);
      assert.ok(!dbMarkdownAtTurnCompleted.includes("\uFFFD"), "must contain zero U+FFFD replacement characters");

      // 2. Verify monotonic UTF-16 offset reconstruction from snapshot + text_delta
      const snapshot = sseEvents.find((e) => e.event === "snapshot");
      assert.ok(snapshot);
      const deltaEvents = sseEvents.filter((e) => e.event === "text_delta");
      assert.ok(deltaEvents.length >= 1, "EOF residual frame must emit at least one text_delta");
      let reconstructed = snapshot.data.turns[0]?.assistantMarkdown ?? "";
      for (const ev of deltaEvents) {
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
      // Verify exact CLI flags received by child (prompt delivered via stdin, NOT argv)
      if (providerId === "codex") {
        assert.deepEqual(startAudit.argv, [
          "exec",
          "--json",
          "--sandbox",
          "read-only",
          "--skip-git-repo-check",
          "-",
        ]);
      } else {
        const expectedAllowed = process.platform === "win32"
          ? "Bash(zy-mail *),Bash(zy-mail.cmd *)"
          : "Bash(zy-mail *)";
        assert.deepEqual(startAudit.argv, [
          "-p",
          "--output-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          "dontAsk",
          "--tools",
          "Bash",
          "--allowedTools",
          expectedAllowed,
          "--disallowedTools",
          "Write,Edit,MultiEdit,NotebookEdit,WebFetch,WebSearch",
        ]);
      }
    });
  }

  it("parses and delivers a unique final JSONL delta written WITHOUT trailing newline after streamed deltas (R2-M21)", async () => {
    insertTestEmail(ctx.db, { id: 202 });
    const binDir = join(ctx.caseRoot, "eof-residual-bins");
    const codexBin = writeMockNodeInlineLauncher(binDir, "codex", [
      `if (process.argv.includes("--version")) {`,
      `  process.stdout.write("codex-cli 0.48.0\\n");`,
      `  process.exit(0);`,
      `}`,
      `process.stdin.resume();`,
      `process.stdin.on("end", () => {`,
      `  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t_eof" }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "agent_message_delta", item_id: "m1", delta: "前半段中文：" }) + "\\n");`,
      `  // Final JSONL frame intentionally omits trailing newline!`,
      `  process.stdout.write(JSON.stringify({ type: "agent_message_delta", item_id: "m1", delta: "EOF_RESIDUAL_UNIQUE_🚀" }));`,
      `  process.exit(0);`,
      `});`,
      ``,
    ].join("\n"));

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("codex", { customBinaryPath: codexBin, setAsDefault: true });

    const created = await mgr.createRun({
      clientRequestId: "req_eof_residual_unique",
      providerId: "codex",
      sourceKind: "email",
      prompt: "EOF residual test",
      meta: { emailId: 202 },
    });

    const sseEvents = [];
    const unsub = mgr.subscribeRunStream(created.run.runId, {
      onEvent(ev) { sseEvents.push(ev); },
    });
    try {
      await waitUntil(() => sseEvents.some((e) => e.event === "run_completed"), {
        label: "eof residual run completed",
      });
    } finally {
      unsub();
    }

    const detail = mgr.getRunDetail(created.run.runId);
    assert.equal(detail.turns[0].assistantMarkdown, "前半段中文：EOF_RESIDUAL_UNIQUE_🚀");
    const deltas = sseEvents.filter((e) => e.event === "text_delta").map((e) => e.data.delta);
    assert.ok(
      deltas.some((d) => d.includes("EOF_RESIDUAL_UNIQUE_🚀"))
      || sseEvents.find((e) => e.event === "snapshot")?.data?.turns?.[0]?.assistantMarkdown?.includes("EOF_RESIDUAL_UNIQUE_🚀"),
      "final newline-less JSONL delta must be delivered over SSE",
    );
  });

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
        tmpRoot: ctx.caseRoot,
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
      tmpRoot: ctx.caseRoot,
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
  it("hard-blocks L2 writes and unknown subcommands via headless PATH readonly shim + CLI guard without falsely blocking 'R&D'", async () => {
    insertTestEmail(ctx.db, { id: 501, subject: "R&D Quarterly Plan" });
    const mock = createMockHeadlessBinary(ctx, "codex", {
      mode: "codex",
      scenario: {
        execZyMailCommands: [
          // L1 allowed commands (including literal `&` in argv such as "R&D")
          { callId: "c_caps", argv: ["capabilities", "--agent-json"] },
          { callId: "c_stats", argv: ["query", "stats", "--agent-json"] },
          { callId: "c_rd", argv: ["query", "search", "--keyword", "R&D", "--agent-json"] },
          // L2 write commands -> blocked by CLI agent-caller-guard with HEADLESS_READONLY_VIOLATION
          { callId: "c_draft", argv: ["draft", "create", "--agent-json"] },
          { callId: "c_todo", argv: ["todo", "done", "1", "--agent-json"] },
          // Unknown/injected subcommands passed as argv -> blocked cleanly by CLI policy (no shell execution)
          { callId: "c_semi", argv: ["query", "stats; echo pwned", "--agent-json"] },
          { callId: "c_amp", argv: ["query", "stats & echo pwned", "--agent-json"] },
          { callId: "c_sub", argv: ["query", "$(whoami)", "--agent-json"] },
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
      tmpRoot: ctx.caseRoot,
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
      timeoutMs: 30_000,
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

    // L1 allowed (including literal "R&D")
    assert.equal(execByCallId.get("c_caps").status, 0);
    const capsJson = JSON.parse(execByCallId.get("c_caps").stdout);
    assert.equal(capsJson.schema_version, 1);
    assert.equal(capsJson.product, "zy-mail");
    assert.equal(capsJson.command, "capabilities");
    assert.equal(execByCallId.get("c_stats").status, 0);
    const statsJson = JSON.parse(execByCallId.get("c_stats").stdout);
    assert.equal(statsJson.schema_version, 1);
    assert.equal(statsJson.product, "zy-mail");
    assert.equal(execByCallId.get("c_rd").status, 0, "literal 'R&D' argv must NOT be falsely blocked by readonly shim");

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

    // Injected subcommand tokens are rejected cleanly without shell execution
    for (const key of ["c_semi", "c_amp", "c_sub"]) {
      const res = execByCallId.get(key);
      assert.notEqual(res.status, 0, `${key} must be rejected`);
      assert.equal(res.stdout.includes("pwned"), false);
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
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: {
        cancelAcpGraceMs: 500,
        processKillGraceMs: 500,
        turnExecutionTimeoutMs: 15_000,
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
    await waitUntil(() => !isPidAlive(startB.pid), { label: "claude hung pid terminated after close()" });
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
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: {
        turnExecutionTimeoutMs: 800,
        processKillGraceMs: 500,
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

  // -------------------------------------------------------------------------
  // 8. Large Multi-Line 30 KiB Prompt via Stdin (Windows .cmd Safe) & >8 MiB Line Overflow Guard
  // -------------------------------------------------------------------------
  it("delivers multi-line 30 KiB prompts over stdin (even for Windows .cmd shims) and fails cleanly on >8 MiB stdout line overflow", async () => {
    insertTestEmail(ctx.db, { id: 701 });

    // 1. Multi-line 30 KiB prompt with special chars (`&`, `%PATH%`, quotes, newlines)
    const multiline30k = Array.from({ length: 700 }, (_, i) => `Line #${i}: R&D %PATH% "quoted" 中文段落 🚀`).join("\n");
    assert.ok(Buffer.byteLength(multiline30k, "utf8") > 30_000);

    const codexMock = createMockHeadlessBinary(ctx, "codex", {
      mode: "codex",
      scenario: { echoPrompt: true, responseText: "STDIN_OK" },
      auditFile: join(ctx.caseRoot, "codex-30k.audit.jsonl"),
    });
    const claudeMock = createMockHeadlessBinary(ctx, "claude", {
      mode: "claude",
      scenario: { echoPrompt: true, responseText: "CLAUDE_STDIN_OK" },
      auditFile: join(ctx.caseRoot, "claude-30k.audit.jsonl"),
    });
    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("codex", { customBinaryPath: codexMock.binaryPath, setAsDefault: true });
    await mgr.connectProvider("claude", { customBinaryPath: claudeMock.binaryPath });

    // 1a. Codex 30 KiB multi-line stdin delivery
    const runLargeCodex = await mgr.createRun({
      clientRequestId: "req_30k_stdin_codex",
      providerId: "codex",
      sourceKind: "email",
      prompt: multiline30k,
      meta: { emailId: 701 },
    });
    await waitUntil(() => mgr.getRunDetail(runLargeCodex.run.runId).run.status === "completed", {
      label: "codex 30k stdin prompt completed",
    });

    const codexStartAudit = codexMock.readAudit().find((e) => e.event === "start");
    assert.ok(codexStartAudit);
    assert.equal(codexStartAudit.argv.some((a) => a.includes("Line #0")), false, "prompt must NEVER be passed in argv");
    assert.ok(codexStartAudit.prompt.includes("Line #0: R&D %PATH% \"quoted\" 中文段落 🚀"));
    assert.ok(codexStartAudit.prompt.includes("Line #699: R&D %PATH% \"quoted\" 中文段落 🚀"));

    // 1b. Claude 30 KiB multi-line stdin delivery (R2-N06)
    const runLargeClaude = await mgr.createRun({
      clientRequestId: "req_30k_stdin_claude",
      providerId: "claude",
      sourceKind: "email",
      prompt: multiline30k,
      meta: { emailId: 701 },
    });
    await waitUntil(() => mgr.getRunDetail(runLargeClaude.run.runId).run.status === "completed", {
      label: "claude 30k stdin prompt completed",
    });

    const claudeStartAudit = claudeMock.readAudit().find((e) => e.event === "start");
    assert.ok(claudeStartAudit);
    assert.equal(claudeStartAudit.argv.some((a) => a.includes("Line #0")), false, "claude prompt must NEVER be passed in argv");
    assert.ok(claudeStartAudit.prompt.includes("Line #0: R&D %PATH% \"quoted\" 中文段落 🚀"));
    assert.ok(claudeStartAudit.prompt.includes("Line #699: R&D %PATH% \"quoted\" 中文段落 🚀"));

    // 2. Windows `.cmd` npm shim resolution (`%~dp0\` and `%dp0%\` forms)
    const { resolveWindowsNodeScriptTarget } = await import("../src/adapters/sidecar/services/agent-runtime/env-builder.js");
    const winShimDir = join(ctx.caseRoot, "win-npm-shim");
    mkdirSync(join(winShimDir, "node_modules", "codex"), { recursive: true });
    const winEntry = join(winShimDir, "node_modules", "codex", "cli.mjs");
    writeFileSync(winEntry, "console.log('ok');\n", "utf8");
    const winCmdTilde = join(winShimDir, "codex-tilde.cmd");
    writeFileSync(winCmdTilde, '@echo off\r\n"%~dp0\\node_modules\\codex\\cli.mjs" %*\r\n', "utf8");
    assert.equal(resolveWindowsNodeScriptTarget(winCmdTilde), winEntry);
    const winCmdDp0 = join(winShimDir, "codex-dp0.cmd");
    writeFileSync(winCmdDp0, '@echo off\r\n"%dp0%\\node_modules\\codex\\cli.mjs" %*\r\n', "utf8");
    assert.equal(resolveWindowsNodeScriptTarget(winCmdDp0), winEntry);

    // 3. Large stdout line (>8 MiB without newline) fails cleanly with AGENT_EXECUTION_FAILED and kills child
    const overflowMock = createMockHeadlessBinary(ctx, "claude", {
      mode: "claude",
      scenario: { oversizedLineBytes: 9 * 1024 * 1024 },
      auditFile: join(ctx.caseRoot, "claude-overflow.audit.jsonl"),
    });
    await mgr.connectProvider("claude", { customBinaryPath: overflowMock.binaryPath });
    const runOverflow = await mgr.createRun({
      clientRequestId: "req_line_overflow",
      providerId: "claude",
      sourceKind: "email",
      prompt: "Trigger line overflow",
      meta: { emailId: 701 },
    });
    await waitUntil(() => mgr.getRunDetail(runOverflow.run.runId).run.status === "failed", {
      label: "line overflow run failed",
    });
    const overflowDetail = mgr.getRunDetail(runOverflow.run.runId);
    assert.equal(overflowDetail.run.errorCode, "AGENT_EXECUTION_FAILED");
    assert.match(overflowDetail.run.errorMessage, /8388608|buffer limit|exceeded/i);
    const overflowStart = await waitUntil(
      () => overflowMock.readAudit().find((e) => e.event === "start"),
      { label: "overflow child start audit" },
    );
    assert.ok(overflowStart?.pid, "overflow child must have logged its PID before termination");
    await waitUntil(() => !isPidAlive(overflowStart.pid), { label: "overflow child killed" });
    assert.equal(isPidAlive(overflowStart.pid), false);
  });

  // -------------------------------------------------------------------------
  // 9. Round 2 Regressions: R2-M12 (Codex Transient Error + Claude Partial Stream) & R2-M03
  // -------------------------------------------------------------------------
  it("succeeds on Codex transient error followed by turn.completed, fails on turn.failed, and omits Claude stream_event without --include-partial-messages (R2-M12)", async () => {
    insertTestEmail(ctx.db, { id: 801 });
    const binDir = join(ctx.caseRoot, "r2-m12-bins");
    const modeFile = join(binDir, "mode.txt");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(modeFile, "transient_ok", "utf8");

    const codexBin = writeMockNodeInlineLauncher(binDir, "codex", [
      `import { readFileSync } from "node:fs";`,
      `if (process.argv.includes("--version")) {`,
      `  process.stdout.write("codex-cli 0.48.0\\n");`,
      `  process.exit(0);`,
      `}`,
      `process.stdin.resume();`,
      `process.stdin.on("end", () => {`,
      `  const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
      `  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t_m12" }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");`,
      `  if (mode === "transient_ok") {`,
      `    process.stdout.write(JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }) + "\\n");`,
      `    process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Recovered after reconnect." } }) + "\\n");`,
      `    process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }) + "\\n");`,
      `    process.exit(0);`,
      `  } else {`,
      `    process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "Fatal model failure" } }) + "\\n");`,
      `    process.exit(1);`,
      `  }`,
      `});`,
      ``,
    ].join("\n"));

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("codex", { customBinaryPath: codexBin, setAsDefault: true });

    // Case A: transient `{"type":"error","message":"Reconnecting..."}` + turn.completed + exit 0 -> completed
    const okRun = await mgr.createRun({
      clientRequestId: "req_m12_transient_ok",
      providerId: "codex",
      sourceKind: "email",
      prompt: "Transient reconnect test",
      meta: { emailId: 801 },
    });
    await waitUntil(() => mgr.getRunDetail(okRun.run.runId).run.status === "completed", {
      label: "transient reconnect run completed",
    });
    assert.equal(mgr.getRunDetail(okRun.run.runId).turns[0].assistantMarkdown, "Recovered after reconnect.");

    // Case B: `turn.failed` still fails cleanly
    writeFileSync(modeFile, "turn_failed", "utf8");
    const failRun = await mgr.createRun({
      clientRequestId: "req_m12_turn_failed",
      providerId: "codex",
      sourceKind: "email",
      prompt: "Fatal turn.failed test",
      meta: { emailId: 801 },
    });
    await waitUntil(() => mgr.getRunDetail(failRun.run.runId).run.status === "failed", {
      label: "turn.failed run failed",
    });
    assert.equal(mgr.getRunDetail(failRun.run.runId).run.errorCode, "AGENT_EXECUTION_FAILED");

    // Case B2 (R3-M19): Codex `{"type":"error","message":"Reconnecting..."}` WITHOUT `turn.completed`
    // even when exiting with code 0 MUST fail the run.
    const transientNoCompleteBin = writeMockNodeInlineLauncher(join(binDir, "no-complete"), "codex", [
      `if (process.argv.includes("--version")) {`,
      `  process.stdout.write("codex-cli 0.48.0\\n");`,
      `  process.exit(0);`,
      `}`,
      `process.stdin.resume();`,
      `process.stdin.on("end", () => {`,
      `  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t_m19" }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }) + "\\n");`,
      `  process.exit(0);`,
      `});`,
      ``,
    ].join("\n"));
    await mgr.connectProvider("codex", { customBinaryPath: transientNoCompleteBin, setAsDefault: true });
    const transientFailRun = await mgr.createRun({
      clientRequestId: "req_r3_m19_transient_no_complete",
      providerId: "codex",
      sourceKind: "email",
      prompt: "Transient error without turn.completed",
      meta: { emailId: 801 },
    });
    await waitUntil(() => mgr.getRunDetail(transientFailRun.run.runId).run.status === "failed", {
      label: "transient error without turn.completed failed",
    });
    assert.equal(mgr.getRunDetail(transientFailRun.run.runId).run.errorCode, "AGENT_EXECUTION_FAILED");

    // Case C: Claude mock omits `stream_event` when `--include-partial-messages` is absent
    const withoutPartial = spawnSync(
      process.execPath,
      [
        MOCK_HEADLESS_CLI_PATH,
        "--mode",
        "claude",
        "--scenario",
        JSON.stringify({ textDeltas: ["Part A", "Part B"] }),
        ...buildHeadlessArgs("claude"),
      ],
      { input: "Hello", encoding: "utf8", env: ctx.env, windowsHide: true },
    );
    assert.equal(withoutPartial.status, 0);
    const linesWithout = withoutPartial.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(
      linesWithout.some((ev) => ev.type === "stream_event"),
      false,
      "Claude mock must NOT emit stream_event without --include-partial-messages",
    );
    assert.ok(linesWithout.some((ev) => ev.type === "assistant" && ev.message?.content?.[0]?.text === "Part APart B"));

    const withPartial = spawnSync(
      process.execPath,
      [
        MOCK_HEADLESS_CLI_PATH,
        "--mode",
        "claude",
        "--scenario",
        JSON.stringify({ textDeltas: ["Part A", "Part B"] }),
        ...buildHeadlessArgs("claude"),
        "--include-partial-messages",
      ],
      { input: "Hello", encoding: "utf8", env: ctx.env, windowsHide: true },
    );
    assert.equal(withPartial.status, 0);
    const linesWith = withPartial.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(
      linesWith.filter((ev) => ev.type === "stream_event").length,
      2,
      "Claude mock should emit stream_event when --include-partial-messages is passed",
    );

    // Case D (R3-M19): Exercise Claude `textDeltas` end-to-end WITHOUT --include-partial-messages
    // through AgentRuntimeManager AND WITH --include-partial-messages through createHeadlessDriver.
    const claudeDeltaMock = createMockHeadlessBinary(ctx, "claude", {
      mode: "claude",
      scenario: { textDeltas: ["Delta 1 ", "Delta 2 🎉"] },
      auditFile: join(ctx.caseRoot, "claude-r3-m19-deltas.audit.jsonl"),
    });
    await mgr.connectProvider("claude", { customBinaryPath: claudeDeltaMock.binaryPath });
    const claudeNoPartialRun = await mgr.createRun({
      clientRequestId: "req_r3_m19_claude_no_partial",
      providerId: "claude",
      sourceKind: "email",
      prompt: "Claude textDeltas without partial flag",
      meta: { emailId: 801 },
    });
    await waitUntil(() => mgr.getRunDetail(claudeNoPartialRun.run.runId).run.status === "completed", {
      label: "claude textDeltas without partial flag completed",
    });
    assert.equal(
      mgr.getRunDetail(claudeNoPartialRun.run.runId).turns[0].assistantMarkdown,
      "Delta 1 Delta 2 🎉",
    );

    const partialDeltas = [];
    const directDriver = createHeadlessDriver({ zymailHome: ctx.zymailHome });
    const partialRes = await directDriver.runTurn({
      runId: "ar_r3_m19_partial_direct",
      turnIndex: 1,
      providerId: "claude",
      binary: claudeDeltaMock.binaryPath,
      args: [...buildHeadlessArgs("claude"), "--include-partial-messages"],
      cwd: ctx.caseRoot,
      env: ctx.env,
      home: ctx.home,
      promptText: "Stream partial deltas",
      onTextDelta: ({ delta }) => partialDeltas.push(delta),
    });
    assert.equal(partialRes.assistantMarkdown, "Delta 1 Delta 2 🎉");
    assert.deepEqual(partialDeltas, ["Delta 1 ", "Delta 2 🎉"]);
  });

  it("prefixes fallback call IDs with t${turnIndex}_ and includes turnIndex on multi-turn headless tool_result events (R2-M03)", async () => {
    insertTestEmail(ctx.db, { id: 802 });
    const binDir = join(ctx.caseRoot, "r2-m03-headless-bins");
    const codexBin = writeMockNodeInlineLauncher(binDir, "codex", [
      `if (process.argv.includes("--version")) {`,
      `  process.stdout.write("codex-cli 0.48.0\\n");`,
      `  process.exit(0);`,
      `}`,
      `process.stdin.resume();`,
      `process.stdin.on("end", () => {`,
      `  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t_m03" }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");`,
      `  // Intentionally omit item.id so headless-driver generates t\${turnIndex}_ fallback callId`,
      `  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "zy-mail query stats --agent-json", aggregated_output: "", exit_code: 0, status: "completed" } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Done." } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");`,
      `  process.exit(0);`,
      `});`,
      ``,
    ].join("\n"));

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("codex", { customBinaryPath: codexBin, setAsDefault: true });

    const created = await mgr.createRun({
      clientRequestId: "req_m03_hl_t1",
      providerId: "codex",
      sourceKind: "email",
      prompt: "Turn 1",
      meta: { emailId: 802 },
    });

    const sseEvents = [];
    const unsub = mgr.subscribeRunStream(created.run.runId, {
      onEvent(ev) { sseEvents.push(ev); },
    });
    try {
      await waitUntil(() => mgr.getRunDetail(created.run.runId).run.status === "completed", {
        label: "headless m03 turn 1 completed",
      });
      await mgr.continueRun(created.run.runId, {
        clientRequestId: "req_m03_hl_t2",
        prompt: "Turn 2",
      });
      await waitUntil(() => {
        const d = mgr.getRunDetail(created.run.runId);
        return d.run.latestTurnIndex === 2 && d.run.status === "completed";
      }, { label: "headless m03 turn 2 completed" });
    } finally {
      unsub();
    }

    const detail = mgr.getRunDetail(created.run.runId);
    const toolResults = detail.events.filter((e) => e.eventType === "tool_result");
    assert.equal(toolResults.length, 2);
    assert.equal(toolResults[0].payload.turnIndex, 1);
    assert.match(toolResults[0].payload.callId, /^t1_codex_call_/);
    assert.equal(toolResults[1].payload.turnIndex, 2);
    assert.match(toolResults[1].payload.callId, /^t2_codex_call_/);

    const sseToolResults = sseEvents.filter((e) => e.event === "tool_result");
    assert.ok(sseToolResults.some((e) => e.data.turnIndex === 2 && /^t2_codex_call_/.test(e.data.callId)));
  });

  // -------------------------------------------------------------------------
  // 10. Round 3 Regressions: R3-M06 (exit fallback with open stdio grandchild)
  //     & R3-M07 (secret redaction in tool_call title & commandDisplay)
  // -------------------------------------------------------------------------
  it("completes Headless runTurn via bounded exit fallback when a detached grandchild keeps stdout/stderr open (R3-M06)", async () => {
    const binDir = join(ctx.caseRoot, "r3-m06-exit-fallback");
    const pidFile = join(ctx.caseRoot, "grandchild.pid");
    const codexBin = writeMockNodeInlineLauncher(binDir, "codex", [
      `import { spawn } from "node:child_process";`,
      `import { writeFileSync } from "node:fs";`,
      `process.stdin.resume();`,
      `process.stdin.on("end", () => {`,
      `  const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], {`,
      `    detached: true,`,
      `    stdio: ["ignore", "inherit", "inherit"],`,
      `    windowsHide: true,`,
      `  });`,
      `  writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");`,
      `  gc.unref();`,
      `  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t_gc" }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Completed before grandchild exit." } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");`,
      `  process.exit(0);`,
      `});`,
      ``,
    ].join("\n"));

    const driver = createHeadlessDriver({ zymailHome: ctx.zymailHome });
    const t0 = Date.now();
    try {
      const result = await driver.runTurn({
        runId: "ar_r3_m06_gc",
        turnIndex: 1,
        providerId: "codex",
        binary: codexBin,
        cwd: ctx.caseRoot,
        env: ctx.env,
        home: ctx.home,
        promptText: "Trigger detached grandchild",
      });
      const elapsedMs = Date.now() - t0;
      assert.equal(result.cancelled, false);
      assert.equal(result.assistantMarkdown, "Completed before grandchild exit.");
      assert.ok(elapsedMs < 3000, `runTurn must resolve via bounded exit fallback, took ${elapsedMs}ms`);
    } finally {
      try {
        const { readFileSync } = await import("node:fs");
        const gcPid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(gcPid) && gcPid > 0) {
          try { process.kill(gcPid, "SIGKILL"); } catch {}
        }
      } catch {}
    }
  });

  it("redacts Bearer tokens, sk- keys, and password= values in headless tool_call title and commandDisplay (R3-M07)", async () => {
    insertTestEmail(ctx.db, { id: 803 });
    const bearerSecret = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "verysecretpayload"].join(".");
    const skSecret = ["sk-ant", "1234567890abcdefXYZ"].join("-");
    const pwSecret = "SuperSecretPass99";
    const leakyCmd = `zy-mail query search --token Bearer ${bearerSecret} --key ${skSecret} --auth password=${pwSecret}`;
    const leakyTitle = `Run with Bearer ${bearerSecret} ${skSecret} password=${pwSecret}`;

    const binDir = join(ctx.caseRoot, "r3-m07-hl-redact");
    const claudeBin = writeMockNodeInlineLauncher(binDir, "claude", [
      `if (process.argv.includes("--version")) {`,
      `  process.stdout.write("claude 1.0.0\\n");`,
      `  process.exit(0);`,
      `}`,
      `process.stdin.resume();`,
      `process.stdin.on("end", () => {`,
      `  process.stdout.write(JSON.stringify({`,
      `    type: "assistant",`,
      `    message: {`,
      `      content: [`,
      `        { type: "tool_use", id: "tc_sec_1", name: "Bash", input: { command: ${JSON.stringify(leakyCmd)}, description: ${JSON.stringify(leakyTitle)} } },`,
      `      ],`,
      `    },`,
      `  }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({`,
      `    type: "user",`,
      `    message: { content: [{ type: "tool_result", tool_use_id: "tc_sec_1", content: "ok", is_error: false }] },`,
      `  }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "Done." }) + "\\n");`,
      `  process.exit(0);`,
      `});`,
      ``,
    ].join("\n"));

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      home: ctx.home,
      env: ctx.env,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("claude", { customBinaryPath: claudeBin, setAsDefault: true });

    const created = await mgr.createRun({
      clientRequestId: "req_r3_m07_hl_redact",
      providerId: "claude",
      sourceKind: "email",
      prompt: "Check secret redaction",
      meta: { emailId: 803 },
    });
    await waitUntil(() => mgr.getRunDetail(created.run.runId).run.status === "completed", {
      label: "r3-m07 headless redact run completed",
    });

    const detail = mgr.getRunDetail(created.run.runId);
    const tc = detail.events.find((e) => e.eventType === "tool_call");
    assert.ok(tc);
    for (const field of ["title", "commandDisplay"]) {
      const value = String(tc.payload[field] ?? "");
      assert.equal(value.includes(bearerSecret), false, `${field} leaked Bearer token: ${value}`);
      assert.equal(value.includes(skSecret), false, `${field} leaked sk- key: ${value}`);
      assert.equal(value.includes(pwSecret), false, `${field} leaked password: ${value}`);
      assert.ok(value.includes("[redacted]"), `${field} should contain [redacted]: ${value}`);
    }
  });

  it("redacts sk- keys, Bearer tokens, and proxy userinfo from non-zero exit stderr (R4-M12)", async () => {
    const skSecret = ["sk-ant", "1234567890abcdefWXYZ"].join("-");
    const bearerSecret = ["eyJhbGciOiJIUzI1NiJ9", "topsecretbearerpayload"].join(".");
    const proxyCreds = "alice:s3cr3tProxyPass";
    const binDir = join(ctx.caseRoot, "r4-m12-hl-stderr");
    const claudeBin = writeMockNodeInlineLauncher(binDir, "claude", [
      `if (process.argv.includes("--version")) {`,
      `  process.stdout.write("claude 1.0.0\\n");`,
      `  process.exit(0);`,
      `}`,
      `process.stderr.write("Request failed via http://${proxyCreds}@proxy.example:8080 Bearer ${bearerSecret} key=${skSecret}\\n");`,
      `process.exit(2);`,
      ``,
    ].join("\n"));

    const driver = createHeadlessDriver();
    await assert.rejects(
      () => driver.runTurn({
        runId: "ar_r4_m12_stderr",
        turnIndex: 1,
        providerId: "claude",
        binary: claudeBin,
        cwd: ctx.caseRoot,
        env: ctx.env,
        home: ctx.home,
        promptText: "Trigger non-zero stderr",
      }),
      (err) => {
        const msg = String(err?.message || "");
        assert.equal(msg.includes(skSecret), false, `stderr leaked sk-: ${msg}`);
        assert.equal(msg.includes(bearerSecret), false, `stderr leaked Bearer: ${msg}`);
        assert.equal(msg.includes(proxyCreds), false, `stderr leaked proxy userinfo: ${msg}`);
        assert.ok(msg.includes("[REDACTED]@proxy.example:8080"), `expected proxy redaction: ${msg}`);
        assert.ok(msg.includes("[redacted]"), `expected token redaction: ${msg}`);
        return true;
      },
    );
  });

  it("preserves final answer when Codex emits multiple anonymous agent_message item.completed events (R4-M13)", async () => {
    const binDir = join(ctx.caseRoot, "r4-m13-codex-anon");
    const codexBin = writeMockNodeInlineLauncher(binDir, "codex", [
      `if (process.argv.includes("--version")) {`,
      `  process.stdout.write("codex 1.0.0\\n");`,
      `  process.exit(0);`,
      `}`,
      `process.stdin.resume();`,
      `process.stdin.on("end", () => {`,
      `  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "First step. " } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Final answer." } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 5 } }) + "\\n");`,
      `  process.exit(0);`,
      `});`,
      ``,
    ].join("\n"));

    const deltas = [];
    const driver = createHeadlessDriver();
    const result = await driver.runTurn({
      runId: "ar_r4_m13_anon",
      turnIndex: 1,
      providerId: "codex",
      binary: codexBin,
      cwd: ctx.caseRoot,
      env: ctx.env,
      home: ctx.home,
      promptText: "Emit two anonymous messages",
      onTextDelta: ({ delta }) => deltas.push(delta),
    });

    assert.equal(result.cancelled, false);
    assert.equal(result.assistantMarkdown, "First step. Final answer.");
    assert.deepEqual(deltas, ["First step. ", "Final answer."]);
  });

  it("resets Claude delta buffer on tool_use-only assistant frame and emits non-prefix assistant text (R5-M06)", async () => {
    const binDir = join(ctx.caseRoot, "r5-m06-claude-delta");
    const claudeBin = writeMockNodeInlineLauncher(binDir, "claude", [
      `if (process.argv.includes("--version")) {`,
      `  process.stdout.write("claude 1.0.0\\n");`,
      `  process.exit(0);`,
      `}`,
      `process.stdin.resume();`,
      `process.stdin.on("end", () => {`,
      `  process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Checking... " } } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tc_m06_1", name: "Bash", input: { command: "echo ok" } }] } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tc_m06_1", content: "ok", is_error: false }] } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Final answer." }] } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: " Note:" } } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: " Verified." }] } }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "" }) + "\\n");`,
      `  process.exit(0);`,
      `});`,
      ``,
    ].join("\n"));

    const deltas = [];
    const driver = createHeadlessDriver();
    const result = await driver.runTurn({
      runId: "ar_r5_m06_claude",
      turnIndex: 1,
      providerId: "claude",
      binary: claudeBin,
      cwd: ctx.caseRoot,
      env: ctx.env,
      home: ctx.home,
      promptText: "Stream delta then tool_use then final answer",
      onTextDelta: ({ delta }) => deltas.push(delta),
    });

    assert.equal(result.cancelled, false);
    assert.equal(result.assistantMarkdown, "Checking... Final answer. Note: Verified.");
    assert.deepEqual(deltas, ["Checking... ", "Final answer.", " Note:", " Verified."]);
  });
});
