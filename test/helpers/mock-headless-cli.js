#!/usr/bin/env node
/**
 * Standalone Mock Headless CLI fixture supporting both Codex (`exec --json`)
 * and Claude Code (`-p --output-format stream-json --verbose`) read-only modes.
 *
 * Designed to stress-test:
 * - Multi-byte UTF-8 Chinese + 4-byte emoji split across raw Buffer chunk boundaries
 * - Half-line JSONL frames and residual final line with NO trailing newline
 * - Codex `item.started` / `item.completed` (`command_execution`) & `agent_message` / `turn.completed`
 * - Claude `assistant` (`tool_use`, `text`) / `user` (`tool_result`) / `result`
 * - Real end-to-end execution of `zy-mail` from child `PATH` (proving readonly shim
 *   + CLI `HEADLESS_READONLY_VIOLATION` and metacharacter blocking)
 * - Auth error reporting, hang/cancel termination, and prompt/history echo assertions.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MOCK_HEADLESS_CLI_PATH = fileURLToPath(import.meta.url);

/**
 * Read JSONL audit entries emitted by `mock-headless-cli.js`.
 * @param {string} auditFilePath
 * @returns {Array<Record<string, unknown>>}
 */
export function readMockHeadlessAudit(auditFilePath) {
  if (!auditFilePath || !existsSync(auditFilePath)) return [];
  const raw = readFileSync(auditFilePath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function appendAudit(auditFile, entry) {
  if (!auditFile) return;
  try {
    mkdirSync(dirname(auditFile), { recursive: true });
    appendFileSync(auditFile, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, "utf8");
  } catch {
    // Ignore audit write errors.
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function readStdinUtf8() {
  return new Promise((resolveStdin) => {
    if (process.stdin.isTTY) {
      resolveStdin("");
      return;
    }
    const chunks = [];
    process.stdin.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
    });
    process.stdin.on("end", () => {
      resolveStdin(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", () => {
      resolveStdin(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.resume();
  });
}

function parseInvocation(argv) {
  let explicitMode = null;
  let scenarioJson = null;
  let scenarioFile = null;
  let auditFile = null;
  let versionRequested = false;
  let claudePrompt = null;
  const passthroughArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && i + 1 < argv.length) {
      explicitMode = argv[++i];
    } else if (arg.startsWith("--mode=")) {
      explicitMode = arg.slice("--mode=".length);
    } else if (arg === "--scenario" && i + 1 < argv.length) {
      scenarioJson = argv[++i];
    } else if (arg.startsWith("--scenario=")) {
      scenarioJson = arg.slice("--scenario=".length);
    } else if (arg === "--scenario-file" && i + 1 < argv.length) {
      scenarioFile = argv[++i];
    } else if (arg.startsWith("--scenario-file=")) {
      scenarioFile = arg.slice("--scenario-file=".length);
    } else if (arg === "--audit-file" && i + 1 < argv.length) {
      auditFile = argv[++i];
    } else if (arg.startsWith("--audit-file=")) {
      auditFile = arg.slice("--audit-file=".length);
    } else {
      passthroughArgs.push(arg);
      if (arg === "--version" || arg === "-V") {
        versionRequested = true;
      } else if (arg === "-p" && i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        claudePrompt = argv[i + 1];
      }
    }
  }

  let detectedMode = explicitMode;
  if (!detectedMode) {
    if (passthroughArgs[0] === "exec" || passthroughArgs.includes("--sandbox")) {
      detectedMode = "codex";
    } else if (passthroughArgs.includes("-p") || passthroughArgs.includes("--output-format")) {
      detectedMode = "claude";
    }
  }

  let prompt = "";
  let readFromStdin = false;
  if (detectedMode === "claude") {
    if (claudePrompt !== null) {
      prompt = claudePrompt;
    } else if (!versionRequested) {
      readFromStdin = true;
    }
  } else if (detectedMode === "codex" && !versionRequested) {
    const last = passthroughArgs[passthroughArgs.length - 1];
    if (!last || last === "-" || last.startsWith("-")) {
      readFromStdin = true;
    } else {
      prompt = last;
    }
  }

  return {
    explicitMode,
    detectedMode,
    scenarioJson,
    scenarioFile,
    auditFile,
    versionRequested,
    passthroughArgs,
    prompt,
    readFromStdin,
  };
}

function loadScenario(parsed, env) {
  let scenario = {};
  const scenarioFile = parsed.scenarioFile || env.MOCK_HEADLESS_SCENARIO_FILE || null;
  if (scenarioFile && existsSync(scenarioFile)) {
    scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));
  }
  const scenarioJson = parsed.scenarioJson || env.MOCK_HEADLESS_SCENARIO || null;
  if (scenarioJson) {
    scenario = { ...scenario, ...JSON.parse(scenarioJson) };
  }
  const auditFile = parsed.auditFile || env.MOCK_HEADLESS_AUDIT_FILE || scenario.auditFile || null;
  const mode = parsed.detectedMode || scenario.mode || "codex";
  return { scenario, auditFile, mode };
}

/**
 * Slice a raw UTF-8 Buffer so that:
 * 1. Multi-byte UTF-8 sequences (3-byte CJK / 4-byte emoji) are intentionally
 *    split RIGHT INSIDE their byte sequences across separate chunks.
 * 2. JSONL lines are split mid-line across chunks.
 */
function buildSplitBufferChunks(rawBuffer) {
  const cutPoints = new Set();
  for (let i = 0; i < rawBuffer.length; i += 1) {
    const b = rawBuffer[i];
    // 4-byte UTF-8 lead byte (0xF0..0xF7): split after byte 1 AND after byte 2
    if (b >= 0xF0 && b <= 0xF7 && i + 3 < rawBuffer.length) {
      cutPoints.add(i + 1);
      cutPoints.add(i + 2);
      i += 3;
      continue;
    }
    // 3-byte UTF-8 lead byte (0xE0..0xEF): split after byte 1
    if (b >= 0xE0 && b <= 0xEF && i + 2 < rawBuffer.length) {
      cutPoints.add(i + 1);
      i += 2;
    }
  }

  // Also ensure at least one mid-line ASCII cut if no multi-byte cuts were found
  if (cutPoints.size === 0 && rawBuffer.length > 24) {
    cutPoints.add(Math.floor(rawBuffer.length / 3));
    cutPoints.add(Math.floor((rawBuffer.length * 2) / 3));
  }

  const sorted = [...cutPoints].filter((p) => p > 0 && p < rawBuffer.length).sort((a, b) => a - b);
  const chunks = [];
  let prev = 0;
  for (const point of sorted) {
    chunks.push(rawBuffer.subarray(prev, point));
    prev = point;
  }
  if (prev < rawBuffer.length) {
    chunks.push(rawBuffer.subarray(prev));
  }
  return chunks;
}

async function writeLines(events, {
  splitUtf8Chunks = false,
  omitTrailingNewline = false,
  chunkDelayMs = 6,
} = {}) {
  const serializedLines = events.map((ev) => JSON.stringify(ev));
  const payloadStr = omitTrailingNewline
    ? serializedLines.join("\n")
    : `${serializedLines.join("\n")}\n`;
  const rawBuffer = Buffer.from(payloadStr, "utf8");

  if (!splitUtf8Chunks) {
    process.stdout.write(rawBuffer);
    return;
  }

  const chunks = buildSplitBufferChunks(rawBuffer);
  for (const slice of chunks) {
    process.stdout.write(slice);
    if (chunkDelayMs > 0) {
      await sleep(chunkDelayMs);
    }
  }
}

function quoteWindowsCmdInvocation(binary, args = []) {
  const tokens = [binary, ...(Array.isArray(args) ? args : [])];
  for (const token of tokens) {
    if (typeof token !== "string") {
      throw new TypeError("Windows command arguments must be strings");
    }
    if (/[\0\r\n"%!]/.test(token)) {
      throw new RangeError("Unsafe character rejected in Windows command argument");
    }
  }
  const escapeToken = (token) => {
    if (token.length === 0) return '""';
    return `"${token.replace(/(\\+)$/u, "$1$1")}"`;
  };
  return `"${tokens.map(escapeToken).join(" ")}"`;
}

function findWindowsZyMailCmd(env = process.env) {
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const pathValue = pathKey ? String(env[pathKey] || "") : "";
  for (const rawDir of pathValue.split(";")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/u, "$1");
    if (!dir) continue;
    const candidate = join(dir, "zy-mail.cmd");
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return "zy-mail.cmd";
}

function executeZyMailCommands(commands, auditFile) {
  const results = [];
  for (const cmd of commands) {
    const argv = Array.isArray(cmd?.argv) ? cmd.argv.map(String) : [];
    const callId = cmd?.callId || `zymail_${results.length + 1}`;
    const label = cmd?.commandDisplay || `zy-mail ${argv.join(" ")}`.trim();
    const res = process.platform === "win32"
      ? spawnSync(
        process.env.ComSpec || "cmd.exe",
        ["/d", "/s", "/c", quoteWindowsCmdInvocation(findWindowsZyMailCmd(process.env), argv)],
        {
          encoding: "utf8",
          env: process.env,
          windowsVerbatimArguments: true,
          windowsHide: true,
        },
      )
      : spawnSync("zy-mail", argv, {
        encoding: "utf8",
        env: process.env,
        windowsHide: true,
      });
    const record = {
      callId,
      argv,
      command: label,
      status: res.status ?? 1,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
      error: res.error ? String(res.error.message || res.error) : null,
    };
    appendAudit(auditFile, { event: "zymail_exec", pid: process.pid, ...record });
    results.push(record);
  }
  return results;
}

function buildCodexEvents({ scenario, prompt, zyMailResults }) {
  const events = [
    { type: "thread.started", thread_id: "thr_mock_codex_1" },
    { type: "turn.started" },
  ];

  // Scripted tool calls
  const scriptedTools = Array.isArray(scenario.toolCalls) ? scenario.toolCalls : [];
  for (let i = 0; i < scriptedTools.length; i += 1) {
    const tool = scriptedTools[i];
    const callId = tool.callId || `cmd_${i + 1}`;
    events.push({
      type: "item.started",
      item: {
        id: callId,
        type: "command_execution",
        command: tool.command || "zy-mail query stats --agent-json",
        status: "in_progress",
      },
    });
    events.push({
      type: "item.completed",
      item: {
        id: callId,
        type: "command_execution",
        command: tool.command || "zy-mail query stats --agent-json",
        aggregated_output: tool.stdout ?? "",
        exit_code: Number.isInteger(tool.exitCode) ? tool.exitCode : 0,
        duration_ms: Number.isFinite(tool.durationMs) ? tool.durationMs : 42,
        status: (tool.exitCode ?? 0) === 0 ? "completed" : "failed",
      },
    });
  }

  // Real executed zy-mail commands
  for (const res of zyMailResults) {
    events.push({
      type: "item.started",
      item: {
        id: res.callId,
        type: "command_execution",
        command: res.command,
        status: "in_progress",
      },
    });
    events.push({
      type: "item.completed",
      item: {
        id: res.callId,
        type: "command_execution",
        command: res.command,
        aggregated_output: res.stdout || res.stderr,
        exit_code: res.status,
        status: res.status === 0 ? "completed" : "failed",
      },
    });
  }

  // Text response
  const responseText = scenario.echoPrompt
    ? `${scenario.responseText ?? "ECHO:"}\n${prompt}`
    : (scenario.responseText ?? "小原邮件分析：确认方案 🚀");

  if (Array.isArray(scenario.textDeltas) && scenario.textDeltas.length > 0) {
    for (const delta of scenario.textDeltas) {
      events.push({
        type: "agent_message_delta",
        item_id: "msg_1",
        delta: String(delta),
      });
    }
    events.push({
      type: "item.completed",
      item: {
        id: "msg_1",
        type: "agent_message",
        text: scenario.textDeltas.join(""),
      },
    });
  } else {
    events.push({
      type: "item.completed",
      item: {
        id: "msg_1",
        type: "agent_message",
        text: responseText,
      },
    });
  }

  if (scenario.includeTurnCompleted !== false) {
    const usage = scenario.usage || { input_tokens: 120, output_tokens: 45, total_tokens: 165 };
    events.push({
      type: "turn.completed",
      usage,
    });
  }

  return events;
}

function buildClaudeEvents({ scenario, prompt, zyMailResults, includePartialMessages = false }) {
  const events = [
    { type: "system", subtype: "init", session_id: "sess_mock_claude_1" },
  ];

  // Scripted tool calls
  const scriptedTools = Array.isArray(scenario.toolCalls) ? scenario.toolCalls : [];
  for (let i = 0; i < scriptedTools.length; i += 1) {
    const tool = scriptedTools[i];
    const callId = tool.callId || `toolu_${i + 1}`;
    events.push({
      type: "assistant",
      message: {
        id: `msg_tool_${i + 1}`,
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: callId,
            name: "Bash",
            input: {
              command: tool.command || "zy-mail query stats --agent-json",
              ...(tool.description ? { description: tool.description } : {}),
            },
          },
        ],
      },
    });
    events.push({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: callId,
            content: tool.stdout ?? "",
            is_error: Boolean(tool.isError || (Number.isInteger(tool.exitCode) && tool.exitCode !== 0)),
          },
        ],
      },
    });
  }

  // Real executed zy-mail commands
  for (const res of zyMailResults) {
    events.push({
      type: "assistant",
      message: {
        id: `msg_${res.callId}`,
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: res.callId,
            name: "Bash",
            input: { command: res.command },
          },
        ],
      },
    });
    events.push({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: res.callId,
            content: res.stdout || res.stderr,
            is_error: res.status !== 0,
          },
        ],
      },
    });
  }

  const responseText = scenario.echoPrompt
    ? `${scenario.responseText ?? "ECHO:"}\n${prompt}`
    : (scenario.responseText ?? "小原邮件分析：确认方案 🚀");

  const hasTextDeltas = Array.isArray(scenario.textDeltas) && scenario.textDeltas.length > 0;
  const finalResultText = hasTextDeltas
    ? scenario.textDeltas.join("")
    : responseText;

  if (hasTextDeltas) {
    if (includePartialMessages) {
      for (const delta of scenario.textDeltas) {
        events.push({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: String(delta) },
          },
        });
      }
    }
    events.push({
      type: "assistant",
      message: {
        id: "msg_final",
        role: "assistant",
        content: [{ type: "text", text: finalResultText }],
      },
    });
  } else {
    events.push({
      type: "assistant",
      message: {
        id: "msg_final",
        role: "assistant",
        content: [{ type: "text", text: responseText }],
      },
    });
  }

  if (scenario.includeResult !== false) {
    const usage = scenario.usage || { input_tokens: 95, output_tokens: 38 };
    events.push({
      type: "result",
      subtype: "success",
      is_error: false,
      stop_reason: "end_turn",
      result: finalResultText,
      usage,
    });
  }

  return events;
}

async function main() {
  const parsed = parseInvocation(process.argv.slice(2));
  const { scenario, auditFile, mode } = loadScenario(parsed, process.env);

  if (parsed.versionRequested) {
    appendAudit(auditFile, {
      event: "version",
      pid: process.pid,
      mode,
      argv: parsed.passthroughArgs,
      env: {
        ZYMAIL_CALLER: process.env.ZYMAIL_CALLER ?? null,
        ZYMAIL_AGENT_TRANSPORT: process.env.ZYMAIL_AGENT_TRANSPORT ?? null,
        ZYMAIL_AGENT_RUN_ID: process.env.ZYMAIL_AGENT_RUN_ID ?? null,
      },
    });
    if (scenario.hangVersion) {
      setInterval(() => {}, 60_000);
      return;
    }
    if (Number.isFinite(scenario.versionDelayMs) && scenario.versionDelayMs > 0) {
      await sleep(scenario.versionDelayMs);
    }
    const versionExitCode = Number.isInteger(scenario.versionExitCode) ? scenario.versionExitCode : 0;
    const versionText = typeof scenario.versionOutput === "string"
      ? scenario.versionOutput
      : (mode === "claude" ? "1.0.50 (Claude Code mock)" : "codex-cli 0.48.0 (mock)");
    if (versionExitCode === 0) {
      process.stdout.write(`${versionText}\n`);
    } else {
      process.stderr.write(`${versionText}\n`);
    }
    process.exit(versionExitCode);
  }

  const resolvedPrompt = parsed.readFromStdin ? await readStdinUtf8() : parsed.prompt;

  appendAudit(auditFile, {
    event: "start",
    pid: process.pid,
    mode,
    argv: parsed.passthroughArgs,
    prompt: resolvedPrompt,
    env: {
      ZYMAIL_CALLER: process.env.ZYMAIL_CALLER ?? null,
      ZYMAIL_AGENT_TRANSPORT: process.env.ZYMAIL_AGENT_TRANSPORT ?? null,
      ZYMAIL_AGENT_RUN_ID: process.env.ZYMAIL_AGENT_RUN_ID ?? null,
      ZYMAIL_HOME: process.env.ZYMAIL_HOME ?? null,
      ZYMAIL_LOCAL_API_TOKEN: process.env.ZYMAIL_LOCAL_API_TOKEN ?? null,
    },
  });

  if (Number.isInteger(scenario.oversizedLineBytes) && scenario.oversizedLineBytes > 0) {
    const chunk = Buffer.alloc(64 * 1024, "a");
    let remaining = scenario.oversizedLineBytes;
    while (remaining > 0) {
      const toWrite = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
      process.stdout.write(toWrite);
      remaining -= toWrite.length;
    }
    setInterval(() => {}, 60_000);
    return;
  }

  if (scenario.hang) {
    if (scenario.ignoreSigterm) {
      process.on("SIGTERM", () => {
        appendAudit(auditFile, { event: "sigterm_ignored", pid: process.pid });
      });
    }
    if (scenario.emitBeforeHang) {
      await writeLines(
        mode === "claude"
          ? [{ type: "assistant", message: { content: [{ type: "text", text: String(scenario.emitBeforeHang) }] } }]
          : [{ type: "agent_message_delta", item_id: "msg_hang", delta: String(scenario.emitBeforeHang) }],
      );
    }
    setInterval(() => {}, 60_000);
    return;
  }

  if (scenario.authError) {
    const authCfg = typeof scenario.authError === "object" ? scenario.authError : {};
    const msg = authCfg.message || "Unauthorized: not logged in, please run login";
    const exitCode = Number.isInteger(authCfg.exitCode) ? authCfg.exitCode : 1;
    if (mode === "claude") {
      await writeLines([
        {
          type: "result",
          subtype: "error",
          is_error: true,
          result: msg,
        },
      ]);
    } else {
      await writeLines([
        {
          type: "turn.failed",
          error: { message: msg },
        },
      ]);
    }
    if (authCfg.stderr) {
      process.stderr.write(`${authCfg.stderr}\n`);
    }
    process.exit(exitCode);
  }

  const zyMailResults = Array.isArray(scenario.execZyMailCommands) && scenario.execZyMailCommands.length > 0
    ? executeZyMailCommands(scenario.execZyMailCommands, auditFile)
    : [];

  const includePartialMessages = parsed.passthroughArgs.includes("--include-partial-messages");
  const events = mode === "claude"
    ? buildClaudeEvents({ scenario, prompt: resolvedPrompt, zyMailResults, includePartialMessages })
    : buildCodexEvents({ scenario, prompt: resolvedPrompt, zyMailResults });

  await writeLines(events, {
    splitUtf8Chunks: Boolean(scenario.splitUtf8Chunks),
    omitTrailingNewline: Boolean(scenario.omitTrailingNewline),
    chunkDelayMs: Number.isFinite(scenario.chunkDelayMs) ? scenario.chunkDelayMs : 6,
  });

  const exitCode = Number.isInteger(scenario.exitCode) ? scenario.exitCode : 0;
  process.exit(exitCode);
}

function isInvokedAsMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(MOCK_HEADLESS_CLI_PATH);
  } catch {
    return resolve(process.argv[1]) === MOCK_HEADLESS_CLI_PATH;
  }
}

if (isInvokedAsMain()) {
  void main();
}
