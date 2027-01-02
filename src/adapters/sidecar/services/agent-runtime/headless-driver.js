/**
 * Controlled L1 read-only Headless CLI driver for Codex (P1) and Claude Code (P2)
 * fallback transport (02 §3.1-3.2, 03 §4.3, 04 §5.3, 06 §7.1).
 *
 * Strict invariants:
 * - Only supports `codex` and `claude`.
 * - NEVER passes `--full-auto`, `--yolo`, `--dangerously-skip-permissions`, or `--approval-mode`.
 * - Binds ONE stateful `StringDecoder("utf8")` + `lineBuffer` per child `stdout`
 *   (NEVER `chunk.toString("utf8")` or `JSON.parse` on raw chunks).
 * - On child close: strictly executes `decoder.end()` -> flush residual non-empty
 *   `lineBuffer` -> return final `assistantMarkdown` so caller synchronously
 *   persists SQLite BEFORE emitting `turn_completed`.
 * - Zero raw email body or attachment text in `tool_result.summary` (<= 256 chars)
 *   and home-redacted `commandDisplay` (<= 512 chars).
 */
import { StringDecoder } from "node:string_decoder";

import { WorkspaceError } from "../../../../domain/errors.js";
import {
  buildCompactedHistoryPrefix,
  formatToolResultSummary,
} from "./acp-driver.js";
import {
  COMMAND_DISPLAY_MAX_CHARS,
  FORBIDDEN_BYPASS_FLAGS,
  HANDSHAKE_TIMEOUT_MS,
  PROCESS_KILL_GRACE_MS,
} from "./constants.js";
import {
  redactHomePath,
  spawnAgentProcess,
  terminateProcessTree,
} from "./env-builder.js";
import { getProviderSpec, resolveHeadlessArgs } from "./registry.js";
import {
  AUTH_REQUIRED_RE,
  OUTDATED_BINARY_RE,
  isCommandResultEnvelope,
  isHighSurrogateCodeUnit,
  sanitizeDisplayText,
  sanitizeToolTitle,
  truncateByCodePoints,
} from "./utils.js";

export const HEADLESS_SUPPORTED_PROVIDERS = Object.freeze(new Set(["codex", "claude"]));

const MAX_LINE_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 16_384;
const MAX_NON_JSON_STDOUT_CHARS = 4096;

const HEADLESS_FORBIDDEN_FLAGS = Object.freeze([
  "--full-auto",
  ...FORBIDDEN_BYPASS_FLAGS,
]);

export const ZYMAIL_READONLY_CLI_GUIDE = [
  "<zymail_readonly_cli_guide>",
  "You are running inside Zy-Mail in L1 read-only headless mode.",
  "Use `zy-mail` read-only CLI commands with `--agent-json` to inspect local email data:",
  "- `zy-mail mail context --email <emailId> --agent-json`: read single email or thread context",
  "- `zy-mail context bundle --email <emailId> --agent-json`: gather related context bundle",
  "- `zy-mail query <stats|search|show|thread|actions> ... --agent-json`: search and query local mail/todos",
  "- `zy-mail attachment text --id <attachmentId> --agent-json`: extract parsed text of an attachment",
  "Local write commands (draft/todo mutations) and sending/recalling are blocked in headless mode.",
  "</zymail_readonly_cli_guide>",
].join("\n");

function assertSupportedHeadlessProvider(providerId) {
  if (typeof providerId !== "string" || !HEADLESS_SUPPORTED_PROVIDERS.has(providerId)) {
    throw new WorkspaceError(
      "INVALID_AGENT_REQUEST",
      `Headless read-only driver only supports codex and claude (got: ${String(providerId)})`,
      { status: 400, retryable: false },
    );
  }
}

function assertHeadlessArgsSafe(args) {
  for (const token of args) {
    if (typeof token !== "string") {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", "Headless CLI args must be strings", {
        status: 400,
        retryable: false,
      });
    }
    for (const forbidden of HEADLESS_FORBIDDEN_FLAGS) {
      if (token === forbidden || token.startsWith(`${forbidden}=`)) {
        throw new WorkspaceError(
          "INVALID_AGENT_REQUEST",
          `Forbidden headless bypass flag rejected: ${forbidden}`,
          { status: 400, retryable: false },
        );
      }
    }
  }
}

/**
 * Build the exact read-only CLI argument vector for Codex or Claude headless
 * mode directly from the provider registry (single source of truth).
 * Prompts are always delivered over stdin, never via argv.
 */
export function buildHeadlessArgs(providerId, { platform = process.platform } = {}) {
  assertSupportedHeadlessProvider(providerId);
  const spec = getProviderSpec(providerId);
  if (!spec?.headlessCommand || !Array.isArray(spec.headlessCommand.args)) {
    throw new WorkspaceError(
      "INVALID_AGENT_REQUEST",
      `Headless command specification missing for provider: ${String(providerId)}`,
      { status: 400, retryable: false },
    );
  }
  const args = resolveHeadlessArgs(spec, platform);
  assertHeadlessArgsSafe(args);
  return args;
}

/**
 * Assemble the prompt passed to a headless CLI child process without mutating
 * the raw `user_prompt` stored in `agent_run_turns`.
 *
 * - Prepends compact `<zymail_readonly_cli_guide>`.
 * - On follow-up turns (`turnIndex > 1`), prepends deterministic compacted
 *   history (`6 turns / 24576B / 24560B`) via `buildCompactedHistoryPrefix`.
 */
export function buildHeadlessPrompt({
  promptText,
  turnIndex = 1,
  previousTurns = [],
  includeGuide = true,
  historyAlreadyIncluded = false,
} = {}) {
  const rawPrompt = String(promptText ?? "");
  const sections = [];
  if (includeGuide) {
    sections.push(ZYMAIL_READONLY_CLI_GUIDE);
  }
  if (turnIndex > 1 && !historyAlreadyIncluded && Array.isArray(previousTurns) && previousTurns.length > 0) {
    const historyPrefix = buildCompactedHistoryPrefix(previousTurns);
    if (historyPrefix) {
      sections.push(`${historyPrefix}\nCurrent user request:\n${rawPrompt}`);
      return sections.join("\n\n");
    }
  }
  sections.push(rawPrompt);
  return sections.join("\n\n");
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const inputTokens = Number.isFinite(raw.input_tokens)
    ? raw.input_tokens
    : (Number.isFinite(raw.inputTokens) ? raw.inputTokens : undefined);
  const outputTokens = Number.isFinite(raw.output_tokens)
    ? raw.output_tokens
    : (Number.isFinite(raw.outputTokens) ? raw.outputTokens : undefined);
  let totalTokens = Number.isFinite(raw.total_tokens)
    ? raw.total_tokens
    : (Number.isFinite(raw.totalTokens) ? raw.totalTokens : undefined);
  if (totalTokens === undefined && inputTokens !== undefined && outputTokens !== undefined) {
    totalTokens = inputTokens + outputTokens;
  }
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return null;
  }
  const usage = {};
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  return usage;
}

function deriveToolTitle(rawCommand, fallback = "Command execution") {
  const trimmed = String(rawCommand ?? "").trim();
  if (!trimmed) return fallback;
  const firstTokens = trimmed.split(/\s+/).slice(0, 3).join(" ");
  return truncateByCodePoints(firstTokens || fallback, 120);
}

function extractCommandString(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? "")).join(" ").trim();
  }
  return "";
}

function isCommandResultV1Envelope(parsed) {
  return Boolean(
    isCommandResultEnvelope(parsed)
    && typeof parsed.status === "string"
    && typeof parsed.code === "string",
  );
}

function extractTextFromContentBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
    } else if (block && typeof block === "object" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function classifyHeadlessError(message, stderr = "", stdoutFallback = "") {
  const primary = String(message || "").trim();
  const combined = `${primary}\n${stderr || ""}\n${stdoutFallback || ""}`;

  if (AUTH_REQUIRED_RE.test(combined)) {
    return new WorkspaceError(
      "AGENT_AUTH_REQUIRED",
      primary || "Agent authentication required",
      { status: 422, retryable: false },
    );
  }
  if (OUTDATED_BINARY_RE.test(combined)) {
    return new WorkspaceError(
      "AGENT_OUTDATED_BINARY",
      primary || "Agent binary does not support required headless read-only flags",
      { status: 422, retryable: false },
    );
  }
  return new WorkspaceError(
    "AGENT_EXECUTION_FAILED",
    primary || "Headless agent execution failed",
    { status: 500, retryable: true },
  );
}

function runProbeCommand(binary, args, {
  cwd,
  env,
  timeoutMs,
  platform,
  zymailHome,
  processKillGraceMs,
  signal = null,
}) {
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(new WorkspaceError("AGENT_RUN_CANCELLED", "Headless probe was cancelled", {
        status: 499,
        retryable: false,
      }));
      return;
    }
    const child = spawnAgentProcess(binary, args, { cwd, env, platform, zymailHome });
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;

    child.stdin?.on?.("error", () => {});
    try {
      child.stdin?.end?.();
    } catch {
      // Ignore stdin close errors.
    }

    const onAbort = async () => {
      if (settled || aborted) return;
      aborted = true;
      await terminateProcessTree(child, { graceMs: processKillGraceMs, platform });
      finish(new WorkspaceError("AGENT_RUN_CANCELLED", "Headless probe was cancelled", {
        status: 499,
        retryable: false,
      }));
    };

    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) rejectRun(err);
      else resolveRun(res);
    };

    const timer = setTimeout(async () => {
      timedOut = true;
      await terminateProcessTree(child, { graceMs: processKillGraceMs, platform });
      finish(new WorkspaceError("AGENT_HANDSHAKE_TIMEOUT", "Headless probe timed out", {
        status: 504,
        retryable: true,
      }));
    }, Math.max(1, timeoutMs));
    timer.unref?.();

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk) => {
      const decoded = stdoutDecoder.write(chunk);
      const remaining = 65_536 - stdout.length;
      if (remaining > 0) stdout += decoded.slice(0, remaining);
    });
    child.stderr?.on("data", (chunk) => {
      const decoded = stderrDecoder.write(chunk);
      const remaining = MAX_STDERR_CHARS - stderr.length;
      if (remaining > 0) stderr += decoded.slice(0, remaining);
    });
    child.once("error", (err) => {
      if (timedOut || aborted) return;
      finish(err);
    });
    child.once("close", (code, exitSignal) => {
      if (timedOut || aborted) return;
      const tailOut = stdoutDecoder.end();
      const tailErr = stderrDecoder.end();
      const remOut = 65_536 - stdout.length;
      if (tailOut && remOut > 0) stdout += tailOut.slice(0, remOut);
      const remErr = MAX_STDERR_CHARS - stderr.length;
      if (tailErr && remErr > 0) stderr += tailErr.slice(0, remErr);
      finish(null, { code, signal: exitSignal, stdout, stderr });
    });
  });
}

/**
 * Headless `/connect` handshake probe (03 §4.1):
 * 1. Verify `<binary> --version` exits 0 within `HANDSHAKE_TIMEOUT_MS` (5000ms).
 * 2. Verify readonly shim `zy-mail capabilities --agent-json` returns valid
 *    `command-result-v1` JSON.
 *
 * Does NOT promote `authStateMap` to `"verified"`.
 */
export async function probeHeadlessHandshake({
  providerId,
  binary,
  shimPath,
  cwd,
  env,
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
  platform = process.platform,
  zymailHome = null,
  processKillGraceMs = PROCESS_KILL_GRACE_MS,
  signal = null,
} = {}) {
  assertSupportedHeadlessProvider(providerId);
  const startedAt = Date.now();
  const remainingMs = () => Math.max(1, timeoutMs - (Date.now() - startedAt));

  const verRes = await runProbeCommand(binary, ["--version"], {
    cwd,
    env,
    timeoutMs: remainingMs(),
    platform,
    zymailHome,
    processKillGraceMs,
    signal,
  });

  if (verRes.code !== 0) {
    throw new WorkspaceError(
      "AGENT_OUTDATED_BINARY",
      `Headless binary --version exited with code ${String(verRes.code)}`,
      { status: 422, retryable: false },
    );
  }

  if (Date.now() - startedAt >= timeoutMs) {
    throw new WorkspaceError("AGENT_HANDSHAKE_TIMEOUT", "Headless probe timed out", {
      status: 504,
      retryable: true,
    });
  }

  const capRes = await runProbeCommand(shimPath, ["capabilities", "--agent-json"], {
    cwd,
    env,
    timeoutMs: remainingMs(),
    platform,
    zymailHome,
    processKillGraceMs,
    signal,
  });

  let parsed = null;
  try {
    parsed = JSON.parse(capRes.stdout.trim());
  } catch {
    parsed = null;
  }

  if (
    capRes.code !== 0
    || !isCommandResultV1Envelope(parsed)
    || parsed.command !== "capabilities"
  ) {
    throw new WorkspaceError(
      "CLI_WRAPPER_NOT_READY",
      "Embedded zy-mail readonly shim capabilities probe failed",
      { status: 409, retryable: false },
    );
  }

  return {
    transport: "headless",
    latencyMs: Math.max(0, Date.now() - startedAt),
    versionOutput: verRes.stdout.trim(),
  };
}

/**
 * Create a stateful, cancel-aware Headless CLI driver supporting Codex and
 * Claude Code read-only execution.
 */
export function createHeadlessDriver({
  platform: defaultPlatform = process.platform,
  zymailHome: defaultZymailHome = null,
  processKillGraceMs: defaultProcessKillGraceMs = PROCESS_KILL_GRACE_MS,
} = {}) {
  const activeChildren = new Map();

  async function terminateEntry(entry, graceMs, { userCancel = true } = {}) {
    if (!entry) return;
    if (userCancel) {
      entry.aborted = true;
    } else {
      entry.abortedForError = true;
    }
    if (!entry.terminatePromise) {
      entry.terminatePromise = terminateProcessTree(entry.child, {
        graceMs: graceMs ?? entry.graceMs,
        platform: entry.platform,
      });
    }
    await entry.terminatePromise;
    await entry.exitPromise;
  }

  async function cancelRun(runId, { graceMs } = {}) {
    const entry = activeChildren.get(runId);
    if (!entry) return;
    await terminateEntry(entry, graceMs, { userCancel: true });
  }

  async function close({ graceMs } = {}) {
    const entries = [...activeChildren.values()];
    await Promise.allSettled(entries.map((entry) => terminateEntry(entry, graceMs, { userCancel: true })));
    activeChildren.clear();
  }

  async function runTurn({
    runId,
    turnIndex = 1,
    providerId,
    binary,
    args: providedArgs = null,
    cwd,
    env,
    home = "",
    promptText,
    previousTurns = [],
    historyAlreadyIncluded = false,
    signal = null,
    platform = defaultPlatform,
    zymailHome = defaultZymailHome,
    processKillGraceMs = defaultProcessKillGraceMs,
    onTextDelta = null,
    onToolCall = null,
    onToolResult = null,
  } = {}) {
    assertSupportedHeadlessProvider(providerId);

    if (signal?.aborted) {
      return {
        stopReason: "cancelled",
        usage: null,
        assistantMarkdown: "",
        cancelled: true,
      };
    }

    const effectivePrompt = buildHeadlessPrompt({
      promptText,
      turnIndex,
      previousTurns,
      includeGuide: true,
      historyAlreadyIncluded,
    });

    const args = Array.isArray(providedArgs) && providedArgs.length > 0
      ? [...providedArgs]
      : buildHeadlessArgs(providerId, { platform });
    assertHeadlessArgsSafe(args);

    const child = spawnAgentProcess(binary, args, {
      cwd,
      env,
      platform,
      zymailHome,
    });

    // Stateful UTF-8 decoders and line buffer bound strictly to this child process.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let lineBuffer = "";
    let stderr = "";
    let nonJsonStdout = "";

    let assistantMarkdown = "";
    let pendingHighSurrogate = "";
    let stopReason = "end_turn";
    let usage = null;
    let detectedError = null;
    let transientError = null;
    let terminalSuccess = false;
    let callSeq = 0;

    // Provider-specific deduplication state.
    const toolCallsById = new Map();
    const codexStreamedByItemId = new Map();
    const codexPendingAnonCalls = [];
    let claudeDeltaBuffer = "";

    const emitTextDelta = (rawDelta, { finalFlush = false } = {}) => {
      let combined = pendingHighSurrogate + String(rawDelta ?? "");
      pendingHighSurrogate = "";
      if (!combined) return;

      if (!finalFlush && isHighSurrogateCodeUnit(combined.charCodeAt(combined.length - 1))) {
        pendingHighSurrogate = combined.slice(-1);
        combined = combined.slice(0, -1);
      }
      if (!combined) return;

      const offset = assistantMarkdown.length;
      assistantMarkdown += combined;
      onTextDelta?.({
        turnIndex,
        offset,
        delta: combined,
        assistantMarkdown,
      });
    };

    const emitToolCallOnce = ({ callId, title, rawCommand }) => {
      if (toolCallsById.has(callId)) return toolCallsById.get(callId);
      const commandDisplay = sanitizeDisplayText(
        rawCommand || title || "",
        { home, maxChars: COMMAND_DISPLAY_MAX_CHARS },
      );
      const safeTitle = sanitizeToolTitle(
        title || deriveToolTitle(rawCommand),
        { home, maxChars: 120 },
      );
      const info = {
        callId,
        startedAt: Date.now(),
        title: safeTitle,
        commandDisplay,
      };
      toolCallsById.set(callId, info);
      onToolCall?.({
        callId,
        title: safeTitle,
        commandDisplay,
        level: "L1",
      });
      return info;
    };

    const emitToolResultEvent = ({ callId, ok, durationMs, rawOutput }) => {
      const summary = formatToolResultSummary(rawOutput, { ok, durationMs });
      onToolResult?.({
        callId,
        ok,
        durationMs,
        summary,
      });
    };

    const handleCodexEvent = (event) => {
      const type = event?.type;
      if (typeof type !== "string") return;

      if (type === "item.started") {
        const item = event.item;
        if (item?.type === "command_execution") {
          const hasExplicitId = typeof item.id === "string" ? item.id.trim().length > 0 : item.id != null;
          const rawCommand = extractCommandString(item.command ?? item.cmd ?? item.args);
          const callId = hasExplicitId
            ? String(item.id)
            : `t${turnIndex}_codex_call_${++callSeq}`;
          if (!hasExplicitId) {
            codexPendingAnonCalls.push({ callId, rawCommand });
          }
          emitToolCallOnce({
            callId,
            title: deriveToolTitle(rawCommand, "Command execution"),
            rawCommand,
          });
        }
        return;
      }

      if (type === "item.updated") {
        const item = event.item;
        if (item?.type === "agent_message" || item?.type === "message" || item?.type === "assistant_message") {
          const itemId = String(item.id || "__codex_msg__");
          if (typeof event.delta === "string" && event.delta.length > 0) {
            const prev = codexStreamedByItemId.get(itemId) || "";
            codexStreamedByItemId.set(itemId, prev + event.delta);
            emitTextDelta(event.delta);
          } else {
            const fullText = typeof item.text === "string"
              ? item.text
              : extractTextFromContentBlocks(item.content);
            if (fullText) {
              const prev = codexStreamedByItemId.get(itemId) || "";
              if (fullText.startsWith(prev)) {
                const suffix = fullText.slice(prev.length);
                if (suffix) {
                  codexStreamedByItemId.set(itemId, fullText);
                  emitTextDelta(suffix);
                }
              } else {
                codexStreamedByItemId.set(itemId, prev + fullText);
                emitTextDelta(fullText);
              }
            }
          }
        }
        return;
      }

      if (
        type === "agent_message_delta"
        || type === "message.delta"
        || type === "response.output_text.delta"
        || type === "text_delta"
      ) {
        const itemId = String(event.item_id || event.itemId || event.id || "__codex_msg__");
        const deltaText = typeof event.delta === "string"
          ? event.delta
          : (typeof event.delta?.text === "string"
            ? event.delta.text
            : (typeof event.text === "string" ? event.text : ""));
        if (deltaText) {
          const prev = codexStreamedByItemId.get(itemId) || "";
          codexStreamedByItemId.set(itemId, prev + deltaText);
          emitTextDelta(deltaText);
        }
        return;
      }

      if (type === "item.completed") {
        const item = event.item;
        if (!item || typeof item !== "object") return;

        if (item.type === "command_execution") {
          const hasExplicitId = typeof item.id === "string" ? item.id.trim().length > 0 : item.id != null;
          const rawCommand = extractCommandString(item.command ?? item.cmd ?? item.args);
          let callId;
          if (hasExplicitId) {
            callId = String(item.id);
          } else {
            const matchIdx = codexPendingAnonCalls.findIndex((c) => c.rawCommand === rawCommand);
            if (matchIdx !== -1) {
              callId = codexPendingAnonCalls.splice(matchIdx, 1)[0].callId;
            } else if (codexPendingAnonCalls.length > 0) {
              callId = codexPendingAnonCalls.shift().callId;
            } else {
              callId = `t${turnIndex}_codex_call_${++callSeq}`;
            }
          }
          const info = emitToolCallOnce({
            callId,
            title: deriveToolTitle(rawCommand, "Command execution"),
            rawCommand,
          });
          const exitCode = Number.isInteger(item.exit_code)
            ? item.exit_code
            : (Number.isInteger(item.exitCode) ? item.exitCode : (item.status === "failed" ? 1 : 0));
          const ok = exitCode === 0 && item.status !== "failed";
          const durationMs = Number.isFinite(item.duration_ms) && item.duration_ms >= 0
            ? Math.round(item.duration_ms)
            : Math.max(0, Date.now() - info.startedAt);
          const stdoutText = typeof item.aggregated_output === "string"
            ? item.aggregated_output
            : (typeof item.stdout === "string"
              ? item.stdout
              : (typeof item.output === "string" ? item.output : ""));
          emitToolResultEvent({
            callId,
            ok,
            durationMs,
            rawOutput: { stdout: stdoutText, exitCode },
          });
          return;
        }

        if (item.type === "agent_message" || item.type === "message" || item.type === "assistant_message") {
          const itemId = String(item.id || "__codex_msg__");
          const fullText = typeof item.text === "string"
            ? item.text
            : extractTextFromContentBlocks(item.content);
          if (fullText) {
            const prev = codexStreamedByItemId.get(itemId) || "";
            if (!prev) {
              codexStreamedByItemId.set(itemId, fullText);
              emitTextDelta(fullText);
            } else if (fullText.startsWith(prev)) {
              const suffix = fullText.slice(prev.length);
              if (suffix) {
                codexStreamedByItemId.set(itemId, fullText);
                emitTextDelta(suffix);
              }
            }
          }
          return;
        }

        if (item.type === "error") {
          const msg = String(item.message || item.error?.message || "Codex item error");
          detectedError = classifyHeadlessError(msg, stderr, nonJsonStdout);
        }
        return;
      }

      if (type === "turn.completed") {
        terminalSuccess = true;
        transientError = null;
        const parsedUsage = normalizeUsage(event.usage);
        if (parsedUsage) usage = parsedUsage;
        if (typeof event.stop_reason === "string" && event.stop_reason) {
          stopReason = event.stop_reason;
        } else if (typeof event.stopReason === "string" && event.stopReason) {
          stopReason = event.stopReason;
        }
        return;
      }

      if (type === "usage") {
        const parsedUsage = normalizeUsage(event.usage ?? event);
        if (parsedUsage) usage = parsedUsage;
        return;
      }

      if (type === "turn.failed") {
        const msg = String(
          event.error?.message
          || (typeof event.error === "string" ? event.error : "")
          || event.message
          || "Codex headless turn failed",
        );
        detectedError = classifyHeadlessError(msg, stderr, nonJsonStdout);
        return;
      }

      if (type === "error") {
        const msg = String(
          event.error?.message
          || (typeof event.error === "string" ? event.error : "")
          || event.message
          || "Codex headless transient error",
        );
        transientError = classifyHeadlessError(msg, stderr, nonJsonStdout);
      }
    };

    const handleClaudeEvent = (event) => {
      const type = event?.type;
      if (typeof type !== "string") return;

      if (type === "stream_event" || type === "content_block_delta") {
        const inner = type === "stream_event" ? event.event : event;
        if (
          inner?.type === "content_block_delta"
          && inner.delta?.type === "text_delta"
          && typeof inner.delta.text === "string"
          && inner.delta.text.length > 0
        ) {
          claudeDeltaBuffer += inner.delta.text;
          emitTextDelta(inner.delta.text);
        }
        return;
      }

      if (type === "assistant") {
        const message = event.message && typeof event.message === "object" ? event.message : event;
        const parsedUsage = normalizeUsage(message?.usage ?? event.usage);
        if (parsedUsage) usage = parsedUsage;

        const content = Array.isArray(message?.content) ? message.content : [];
        let messageText = "";
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
            messageText += block.text;
          } else if (block.type === "tool_use") {
            const callId = String(block.id || `t${turnIndex}_claude_call_${++callSeq}`);
            const rawCommand = extractCommandString(
              block.input?.command ?? block.input?.argv ?? block.name ?? "Bash",
            );
            const title = typeof block.input?.description === "string" && block.input.description.trim()
              ? block.input.description.trim()
              : deriveToolTitle(rawCommand, String(block.name || "Bash"));
            emitToolCallOnce({
              callId,
              title,
              rawCommand,
            });
          }
        }

        if (messageText) {
          if (!claudeDeltaBuffer) {
            emitTextDelta(messageText);
          } else if (messageText.startsWith(claudeDeltaBuffer)) {
            const suffix = messageText.slice(claudeDeltaBuffer.length);
            if (suffix) emitTextDelta(suffix);
          }
          claudeDeltaBuffer = "";
        }
        return;
      }

      if (type === "user") {
        const message = event.message && typeof event.message === "object" ? event.message : event;
        const content = Array.isArray(message?.content) ? message.content : [];
        for (const block of content) {
          if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
          const callId = String(block.tool_use_id || block.id || `t${turnIndex}_claude_call_${++callSeq}`);
          const info = emitToolCallOnce({
            callId,
            title: "Tool call",
            rawCommand: "",
          });
          const ok = block.is_error !== true;
          const durationMs = Math.max(0, Date.now() - info.startedAt);
          let rawText = extractTextFromContentBlocks(block.content);
          if (!rawText && typeof event.tool_use_result?.stdout === "string") {
            rawText = event.tool_use_result.stdout;
          }
          emitToolResultEvent({
            callId,
            ok,
            durationMs,
            rawOutput: { stdout: rawText, exitCode: ok ? 0 : 1 },
          });
        }
        return;
      }

      if (type === "result") {
        const parsedUsage = normalizeUsage(event.usage);
        if (parsedUsage) usage = parsedUsage;
        if (typeof event.stop_reason === "string" && event.stop_reason) {
          stopReason = event.stop_reason;
        } else if (typeof event.stopReason === "string" && event.stopReason) {
          stopReason = event.stopReason;
        } else if (typeof event.subtype === "string" && event.subtype === "success") {
          stopReason = "end_turn";
        }

        const isErr = event.is_error === true
          || (typeof event.subtype === "string" && event.subtype.startsWith("error"));
        if (isErr) {
          const msg = String(
            (typeof event.result === "string" && event.result)
            || event.error?.message
            || (typeof event.error === "string" ? event.error : "")
            || (Array.isArray(event.errors) ? event.errors.join("; ") : "")
            || "Claude headless turn failed",
          );
          detectedError = classifyHeadlessError(msg, stderr, nonJsonStdout);
          return;
        }

        terminalSuccess = true;
        transientError = null;

        if (typeof event.result === "string" && event.result.length > 0 && assistantMarkdown.length === 0) {
          emitTextDelta(event.result);
        }
        return;
      }

      if (type === "error") {
        const msg = String(
          event.error?.message
          || (typeof event.error === "string" ? event.error : "")
          || event.message
          || "Claude headless error",
        );
        detectedError = classifyHeadlessError(msg, stderr, nonJsonStdout);
      }
    };

    const processLine = (rawLine) => {
      const trimmed = rawLine.replace(/\r$/u, "").trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        const remaining = MAX_NON_JSON_STDOUT_CHARS - nonJsonStdout.length;
        if (remaining > 0) {
          nonJsonStdout += `${trimmed}\n`.slice(0, remaining);
        }
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      if (providerId === "codex") {
        handleCodexEvent(parsed);
      } else {
        handleClaudeEvent(parsed);
      }
    };

    let resolveExit;
    const exitPromise = new Promise((resolveFn) => {
      resolveExit = resolveFn;
    });

    const entry = {
      runId,
      child,
      platform,
      graceMs: processKillGraceMs,
      aborted: false,
      abortedForError: false,
      terminatePromise: null,
      exitPromise,
    };
    if (runId) {
      activeChildren.set(runId, entry);
    }

    const drainCompleteLines = () => {
      let offset = 0;
      let newlineIndex = lineBuffer.indexOf("\n", offset);
      while (newlineIndex !== -1) {
        const line = lineBuffer.slice(offset, newlineIndex);
        offset = newlineIndex + 1;
        processLine(line);
        newlineIndex = lineBuffer.indexOf("\n", offset);
      }
      if (offset > 0) {
        lineBuffer = lineBuffer.slice(offset);
      }
    };

    child.stdout?.on("data", (chunk) => {
      if (entry.aborted || entry.abortedForError) return;
      try {
        const text = stdoutDecoder.write(chunk);
        if (!text) return;
        lineBuffer += text;
        drainCompleteLines();
        if (
          lineBuffer.length > MAX_LINE_BUFFER_BYTES / 3
          && Buffer.byteLength(lineBuffer, "utf8") > MAX_LINE_BUFFER_BYTES
        ) {
          lineBuffer = "";
          detectedError = new WorkspaceError(
            "AGENT_EXECUTION_FAILED",
            `Headless CLI stdout line exceeded ${MAX_LINE_BUFFER_BYTES} byte limit`,
            { status: 500, retryable: true },
          );
          void terminateEntry(entry, processKillGraceMs, { userCancel: false });
        }
      } catch (err) {
        lineBuffer = "";
        detectedError = classifyHeadlessError(
          err?.message || "Failed to process headless CLI stdout",
          stderr,
          nonJsonStdout,
        );
        void terminateEntry(entry, processKillGraceMs, { userCancel: false });
      }
    });

    child.stderr?.on("data", (chunk) => {
      const text = stderrDecoder.write(chunk);
      const remaining = MAX_STDERR_CHARS - stderr.length;
      if (remaining > 0) {
        stderr += text.slice(0, remaining);
      }
    });

    // Deliver the prompt over stdin to avoid Windows argv length limits and cmd.exe escaping issues.
    child.stdin?.on?.("error", () => {});
    try {
      child.stdin?.end?.(effectivePrompt, "utf8");
    } catch {
      // Ignore stdin write/close error.
    }

    const onAbort = () => {
      void terminateEntry(entry, processKillGraceMs, { userCancel: true });
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    try {
      const { code, error: spawnError } = await new Promise((resolveClose) => {
        let settled = false;
        let exitFallbackTimer = null;
        const clearExitFallback = () => {
          if (exitFallbackTimer) {
            clearTimeout(exitFallbackTimer);
            exitFallbackTimer = null;
          }
        };
        const done = (payload) => {
          if (settled) return;
          settled = true;
          clearExitFallback();
          resolveClose(payload);
        };
        child.once("error", (err) => done({ code: null, signal: null, error: err }));
        child.once("close", (exitCode, exitSignal) => done({ code: exitCode, signal: exitSignal, error: null }));
        child.once("exit", (exitCode, exitSignal) => {
          if (settled) return;
          const fallbackMs = (entry.aborted || entry.abortedForError || signal?.aborted) ? 100 : 250;
          exitFallbackTimer = setTimeout(() => {
            if (settled) return;
            try { child.stdout?.destroy?.(); } catch {}
            try { child.stderr?.destroy?.(); } catch {}
            done({ code: exitCode, signal: exitSignal, error: null });
          }, fallbackMs);
          exitFallbackTimer.unref?.();
        });
      });

      // Strict flush order on close (04 §5.3):
      // 1. decoder.end()
      // 2. flush residual non-empty lineBuffer
      // 3. flush any pending lone surrogate
      // 4. return final assistantMarkdown for synchronous DB UPDATE before turn_completed
      if (!entry.aborted && !entry.abortedForError) {
        const stdoutTail = stdoutDecoder.end();
        if (stdoutTail) {
          lineBuffer += stdoutTail;
        }
        drainCompleteLines();
        if (lineBuffer.trim().length > 0) {
          if (Buffer.byteLength(lineBuffer, "utf8") > MAX_LINE_BUFFER_BYTES) {
            detectedError = new WorkspaceError(
              "AGENT_EXECUTION_FAILED",
              `Headless CLI stdout line exceeded ${MAX_LINE_BUFFER_BYTES} byte limit`,
              { status: 500, retryable: true },
            );
          } else {
            processLine(lineBuffer);
          }
          lineBuffer = "";
        }
        if (pendingHighSurrogate) {
          emitTextDelta("", { finalFlush: true });
        }
      }

      const stderrTail = stderrDecoder.end();
      const remErr = MAX_STDERR_CHARS - stderr.length;
      if (stderrTail && remErr > 0) {
        stderr += stderrTail.slice(0, remErr);
      }

      if (entry.aborted || signal?.aborted) {
        return {
          stopReason: "cancelled",
          usage,
          assistantMarkdown,
          cancelled: true,
        };
      }

      if (spawnError) {
        throw classifyHeadlessError(spawnError.message || "Failed to spawn headless CLI", stderr, nonJsonStdout);
      }

      if (detectedError) {
        throw detectedError;
      }

      if (transientError && (code !== 0 || !terminalSuccess)) {
        throw transientError;
      }

      if (code !== 0) {
        const msg = stderr.trim() || nonJsonStdout.trim() || `Headless CLI exited with code ${String(code)}`;
        throw classifyHeadlessError(redactHomePath(msg, home), stderr, nonJsonStdout);
      }

      return {
        stopReason,
        usage,
        assistantMarkdown,
        cancelled: false,
      };
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (runId && activeChildren.get(runId) === entry) {
        activeChildren.delete(runId);
      }
      resolveExit();
    }
  }

  return {
    runTurn,
    cancelRun,
    close,
    get activeCount() {
      return activeChildren.size;
    },
  };
}
