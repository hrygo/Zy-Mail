/**
 * Official `@agentclientprotocol/sdk@2.16.1` (`ClientApp` + `ndJsonStream`)
 * ACP v1 client driver, one-shot `/connect` handshake probe, deterministic
 * 6-turn / 24 KiB history compaction, and tool-result privacy summarization
 * (02 §3.2, 03 §4.1, 04 §5.3).
 */
import { Readable, Writable } from "node:stream";

import {
  AGENT_METHODS,
  CLIENT_METHODS,
  ClientApp,
  PROTOCOL_VERSION,
  RequestError,
  ndJsonStream,
} from "@agentclientprotocol/sdk";

import { WorkspaceError } from "../../../../domain/errors.js";
import {
  COMMAND_DISPLAY_MAX_CHARS,
  HANDSHAKE_TIMEOUT_MS,
  HISTORY_MAX_BYTES,
  HISTORY_MAX_TURNS,
  HISTORY_TRUNCATE_CONTENT_MAX_BYTES,
  HISTORY_TRUNCATE_SUFFIX,
  PROCESS_KILL_GRACE_MS,
  TERMINAL_RUN_STATUSES,
  TOOL_RESULT_SUMMARY_MAX_CHARS,
} from "./constants.js";
import { spawnAgentProcess, terminateProcessTree } from "./env-builder.js";
import {
  AUTH_REQUIRED_RE,
  OUTDATED_BINARY_RE,
  isHighSurrogateCodeUnit,
  normalizeCommandResultEnvelope,
  normalizeUsage,
  sanitizeDisplayText,
  sanitizeToolTitle,
  truncateByCodePoints,
} from "./utils.js";

const WORKER_STDERR_MAX_BYTES = 16_384;

function isMeaningfulField(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function mergeToolCallArray(prev, next) {
  if (!Array.isArray(next) || next.length === 0) {
    if (Array.isArray(prev) && prev.length > 0) return prev;
    return isMeaningfulField(next) ? next : (prev ?? null);
  }
  const base = Array.isArray(prev) ? prev : [];
  const seen = new Set(base.map((item) => JSON.stringify(item)));
  const merged = [...base];
  for (const item of next) {
    const key = JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

const KNOWN_ACP_SESSION_UPDATES = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "plan_update",
  "plan_removed",
  "available_commands_update",
  "current_mode_update",
  "config_option_update",
  "session_info_update",
  "usage_update",
  "notice",
  "compaction_update",
  "compaction_summary_chunk",
  "subagent_update",
  "session_message",
  "session_message_chunk",
]);

/**
 * Truncate a string to at most `maxUtf8Bytes` without ever splitting a Unicode
 * code point or UTF-16 surrogate pair.
 */
export function truncateUtf8CodePointSafe(text, maxUtf8Bytes) {
  const str = String(text ?? "");
  if (maxUtf8Bytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxUtf8Bytes) return str;

  let usedBytes = 0;
  let endIndex = 0;
  for (const cp of str) {
    const cpBytes = Buffer.byteLength(cp, "utf8");
    if (usedBytes + cpBytes > maxUtf8Bytes) break;
    usedBytes += cpBytes;
    endIndex += cp.length;
  }
  return str.slice(0, endIndex);
}

/**
 * Deterministic 6-turn / 24 KiB compacted history prefix builder (02 §3.2).
 *
 * 1. Keep at most the latest `maxTurns` (6) terminal non-empty turns in
 *    `turnIndex ASC` order.
 * 2. Format each turn as:
 *    `[Turn #<turnIndex> | status=<status>]\nUser: <userPrompt>\nAssistant: <assistantMarkdown>\n`
 * 3. Drop oldest full turns first while total UTF-8 bytes > `maxBytes` (24576).
 * 4. If a single remaining turn still exceeds `maxBytes`, truncate at a valid
 *    Unicode code-point boundary to `<= 24560` UTF-8 bytes (or
 *    `maxBytes - byteLength(suffix)`) and append `\n[...truncated]`.
 */
export function buildCompactedHistoryPrefix(turns, {
  maxTurns = HISTORY_MAX_TURNS,
  maxBytes = HISTORY_MAX_BYTES,
} = {}) {
  if (!Array.isArray(turns) || turns.length === 0) return "";

  const eligible = turns
    .filter((turn) => {
      if (!turn || !TERMINAL_RUN_STATUSES.has(turn.status)) return false;
      const userText = String(turn.userPrompt ?? turn.user_prompt ?? "").trim();
      const assistantText = String(turn.assistantMarkdown ?? turn.assistant_markdown ?? "").trim();
      return userText.length > 0 || assistantText.length > 0;
    })
    .sort((a, b) => Number(a.turnIndex ?? a.turn_index ?? 0) - Number(b.turnIndex ?? b.turn_index ?? 0));

  if (eligible.length === 0) return "";

  const selected = eligible.slice(-Math.max(1, maxTurns));
  const formatted = selected.map((turn) => {
    const idx = Number(turn.turnIndex ?? turn.turn_index ?? 1);
    const status = String(turn.status ?? "completed");
    const userPrompt = String(turn.userPrompt ?? turn.user_prompt ?? "");
    const assistantMarkdown = String(turn.assistantMarkdown ?? turn.assistant_markdown ?? "");
    return `[Turn #${idx} | status=${status}]\nUser: ${userPrompt}\nAssistant: ${assistantMarkdown}\n`;
  });

  while (formatted.length > 1 && Buffer.byteLength(formatted.join(""), "utf8") > maxBytes) {
    formatted.shift();
  }

  const combined = formatted.join("");
  if (Buffer.byteLength(combined, "utf8") <= maxBytes) {
    return combined;
  }

  const suffixBytes = Buffer.byteLength(HISTORY_TRUNCATE_SUFFIX, "utf8");
  const contentLimit = Math.min(
    HISTORY_TRUNCATE_CONTENT_MAX_BYTES,
    Math.max(0, maxBytes - suffixBytes),
  );
  const truncated = truncateUtf8CodePointSafe(combined, contentLimit);
  return `${truncated}${HISTORY_TRUNCATE_SUFFIX}`;
}

/**
 * Privacy-safe tool result summary (02 §3.2 #4): NEVER stores raw email body
 * or attachment text. Parses `command-result-v1` (or `schema_version: 1, product: "zy-mail"`)
 * down to `{ code, status, count }` or falls back to `"exit=<n> (<ms>ms)"`, hard-capped at 256 chars.
 */
export function formatToolResultSummary(rawOutput, { ok = true, durationMs = 0 } = {}) {
  const envelope = normalizeCommandResultEnvelope(rawOutput);
  if (envelope) {
    const summaryObj = {
      code: envelope.code ?? (envelope.ok ? "OK" : "ERROR"),
      status: envelope.status ?? (envelope.ok ? "ok" : "error"),
    };
    const data = envelope.data;
    if (data && typeof data === "object") {
      if (typeof data.count === "number") summaryObj.count = data.count;
      else if (typeof data.total === "number") summaryObj.count = data.total;
      else if (Array.isArray(data.items)) summaryObj.count = data.items.length;
    }
    return truncateByCodePoints(JSON.stringify(summaryObj), TOOL_RESULT_SUMMARY_MAX_CHARS);
  }

  let exitCode = ok ? 0 : 1;
  if (rawOutput && typeof rawOutput === "object" && Number.isInteger(rawOutput.exitCode)) {
    exitCode = rawOutput.exitCode;
  }
  const ms = Math.max(0, Math.round(Number(durationMs) || 0));
  return truncateByCodePoints(`exit=${exitCode} (${ms}ms)`, TOOL_RESULT_SUMMARY_MAX_CHARS);
}

/**
 * Classify ACP / subprocess errors into canonical Sidecar error codes.
 */
export function classifyAcpError(error, stderr = "", { home = "" } = {}) {
  if (error instanceof WorkspaceError) return error;

  const message = String(error?.message || "");
  const combined = `${message}\n${stderr || ""}`;
  const safeMessage = message ? sanitizeDisplayText(message, { home, maxChars: 1024 }) : "";

  if (OUTDATED_BINARY_RE.test(combined)) {
    return new WorkspaceError("AGENT_OUTDATED_BINARY", "Agent binary does not support ACP mode", {
      status: 422,
      retryable: false,
      cause: error,
    });
  }

  const code = error?.code ?? error?.rpcError?.code;
  if (code === -32000 || code === -32001 || code === 401 || AUTH_REQUIRED_RE.test(combined)) {
    return new WorkspaceError("AGENT_AUTH_REQUIRED", safeMessage || "Agent authentication required", {
      status: 422,
      retryable: false,
      cause: error,
    });
  }

  return new WorkspaceError("AGENT_EXECUTION_FAILED", safeMessage || "ACP agent execution failed", {
    status: 500,
    retryable: true,
    cause: error,
  });
}

function createFilteredAcpStream(child, { onSessionUpdate = null, onUnknownSessionUpdate = null } = {}) {
  child.stdin?.on?.("error", () => {
    // Ignore EPIPE when agent exits before stdin closes.
  });

  const rawStream = ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout),
  );

  const filter = new TransformStream({
    transform(message, controller) {
      if (
        message
        && typeof message === "object"
        && !("id" in message)
        && message.method === CLIENT_METHODS.session_update
      ) {
        const updateType = message.params?.update?.sessionUpdate;
        if (typeof updateType === "string" && !KNOWN_ACP_SESSION_UPDATES.has(updateType)) {
          onUnknownSessionUpdate?.(updateType, message.params);
          return;
        }
        // Route session/update directly without passing through ClientApp's
        // strict Zod SessionUpdateRouter so minor vendor schema drift (e.g.
        // missing `title` on `tool_call`) is never silently dropped.
        try {
          onSessionUpdate?.(message.params);
        } catch {
          // Guard stream against listener errors.
        }
        return;
      }
      controller.enqueue(message);
    },
  });

  return {
    writable: rawStream.writable,
    readable: rawStream.readable.pipeThrough(filter),
  };
}

function withTimeout(promise, timeoutMs, onTimeout, signal = null) {
  if (signal?.aborted) {
    return Promise.reject(new WorkspaceError("AGENT_RUN_CANCELLED", "Agent run was cancelled", {
      status: 499,
      retryable: false,
    }));
  }
  let timer = null;
  let onAbort = null;
  const racers = [
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(onTimeout());
      }, Math.max(1, timeoutMs));
      timer.unref?.();
    }),
  ];
  if (signal) {
    racers.push(new Promise((_, reject) => {
      onAbort = () => {
        reject(new WorkspaceError("AGENT_RUN_CANCELLED", "Agent run was cancelled", {
          status: 499,
          retryable: false,
        }));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }));
  }
  return Promise.race(racers).finally(() => {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  });
}

function lockedInitializeParams(appVersion) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    clientInfo: {
      name: "zy-mail",
      version: String(appVersion || "2.7.0"),
    },
    clientCapabilities: {
      fs: {
        readTextFile: false,
        writeTextFile: false,
      },
      terminal: false,
    },
  };
}

/**
 * One-shot `/connect` ACP handshake probe: `initialize` -> `session/new`
 * within `timeoutMs` (5000ms), unconditionally terminating the process tree in
 * `finally` (never pooled, never receives `ZYMAIL_AGENT_RUN_ID`).
 */
export async function probeAcpHandshake({
  binary,
  binaryMtimeMs = null,
  args = [],
  cwd,
  env,
  home = "",
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
  appVersion = "2.7.0",
  platform = process.platform,
  zymailHome = null,
  processKillGraceMs = PROCESS_KILL_GRACE_MS,
  signal = null,
} = {}) {
  const startedAt = Date.now();
  const child = spawnAgentProcess(binary, args, { cwd, env, platform, zymailHome });
  let stderr = "";
  let stderrEnded = !child.stderr;
  let exitInfo = null;
  let connection = null;

  const stderrEndedPromise = child.stderr
    ? new Promise((resolveStderr) => {
      const done = () => {
        stderrEnded = true;
        resolveStderr();
      };
      child.stderr.once("end", done);
      child.stderr.once("close", done);
    })
    : Promise.resolve();

  let resolveChildClose;
  const childClosePromise = new Promise((resolveClose) => {
    resolveChildClose = resolveClose;
  });

  child.stderr?.on("data", (chunk) => {
    const remaining = 8192 - stderr.length;
    if (remaining > 0) {
      stderr += chunk.toString("utf8").slice(0, remaining);
    }
  });

  const earlyExitPromise = new Promise((_, reject) => {
    child.once("error", (err) => {
      resolveChildClose();
      reject(err);
    });
    child.once("close", (code, signal) => {
      exitInfo = { code, signal };
      resolveChildClose();
      reject(new Error(`ACP probe process exited early (code=${code}, signal=${signal})`));
    });
  });
  earlyExitPromise.catch(() => {});

  try {
    const stream = createFilteredAcpStream(child);
    const app = new ClientApp({ name: "zy-mail" })
      .onRequest(CLIENT_METHODS.session_request_permission, (raw) => raw, async () => ({
        outcome: { outcome: "cancelled" },
      }))
      .onRequest("*", ({ method }) => {
        throw RequestError.methodNotFound(method);
      })
      .onNotification("*", () => {});

    connection = app.connect(stream);

    const handshakeWork = async () => {
      const initRes = await connection.agent.request(
        AGENT_METHODS.initialize,
        lockedInitializeParams(appVersion),
      );
      const sessionRes = await connection.agent.request(AGENT_METHODS.session_new, {
        cwd,
        mcpServers: [],
      });
      return { initRes, sessionRes };
    };

    const { initRes, sessionRes } = await withTimeout(
      Promise.race([handshakeWork(), earlyExitPromise]),
      timeoutMs,
      () => new WorkspaceError("AGENT_HANDSHAKE_TIMEOUT", "ACP handshake timed out", {
        status: 504,
        retryable: true,
      }),
      signal,
    );

    return {
      transport: "acp",
      protocolVersion: initRes?.protocolVersion ?? PROTOCOL_VERSION,
      latencyMs: Math.max(0, Date.now() - startedAt),
      agentInfo: initRes?.agentInfo ?? null,
      agentCapabilities: initRes?.agentCapabilities ?? null,
      sessionId: sessionRes?.sessionId ?? null,
    };
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === "AGENT_HANDSHAKE_TIMEOUT") {
      throw error;
    }
    // B-01: On Linux CI, stdout EOF can close ndJsonStream ("ACP connection closed")
    // slightly BEFORE stderr finishes flushing. Wait a bounded flush window so
    // stderr (e.g. outdated binary / auth message) is captured before classifying.
    if (!signal?.aborted && (!exitInfo || !stderrEnded)) {
      const flushWindowMs = Math.min(300, Math.max(1, timeoutMs));
      let flushTimer = null;
      let onFlushAbort = null;
      const racers = [
        Promise.allSettled([childClosePromise, stderrEndedPromise]),
        new Promise((resolveTimer) => {
          flushTimer = setTimeout(resolveTimer, flushWindowMs);
          flushTimer.unref?.();
        }),
      ];
      if (signal) {
        racers.push(new Promise((resolveAbort) => {
          onFlushAbort = resolveAbort;
          signal.addEventListener("abort", onFlushAbort, { once: true });
        }));
      }
      await Promise.race(racers).finally(() => {
        if (flushTimer) clearTimeout(flushTimer);
        if (signal && onFlushAbort) signal.removeEventListener("abort", onFlushAbort);
      });
    }
    if (error instanceof WorkspaceError) throw error;
    if (exitInfo && OUTDATED_BINARY_RE.test(stderr)) {
      throw new WorkspaceError("AGENT_OUTDATED_BINARY", "Agent binary does not support ACP mode", {
        status: 422,
        retryable: false,
        cause: error,
      });
    }
    throw classifyAcpError(error, stderr, { home });
  } finally {
    try {
      connection?.close?.();
    } catch {
      // Ignore close errors.
    }
    await terminateProcessTree(child, { graceMs: processKillGraceMs, platform });
  }
}

/**
 * Persistent ACP v1 Worker strictly bound to ONE `runId`.
 */
export function createAcpWorker({
  runId,
  providerId,
  binary,
  binaryMtimeMs = null,
  args = [],
  cwd,
  env,
  home = "",
  appVersion = "2.7.0",
  platform = process.platform,
  zymailHome = null,
  processKillGraceMs = PROCESS_KILL_GRACE_MS,
  debug = env?.ZYMAIL_DEBUG_AGENT === "1",
  onExit = null,
  onUnauthorizedReverseCall = null,
  onAvailableCommandsUpdate = null,
} = {}) {
  const child = spawnAgentProcess(binary, args, { cwd, env, platform, zymailHome });
  const allowSessionScopes = new Set();

  let stderrChunks = [];
  let stderrBytes = 0;
  let stderrEnded = !child.stderr;
  let alive = true;
  let initialized = false;
  let acpSessionId = null;
  let loadSession = false;
  let supportsResume = false;
  let activeTurnHooks = null;
  let closedByClient = false;

  const stderrEndedPromise = child.stderr
    ? new Promise((resolveStderr) => {
      const done = () => {
        stderrEnded = true;
        resolveStderr();
      };
      child.stderr.once("end", done);
      child.stderr.once("close", done);
    })
    : Promise.resolve();

  const appendStderr = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    if (buf.length === 0) return;
    if (buf.length >= WORKER_STDERR_MAX_BYTES) {
      stderrChunks = [buf.subarray(buf.length - WORKER_STDERR_MAX_BYTES)];
      stderrBytes = WORKER_STDERR_MAX_BYTES;
      return;
    }
    stderrChunks.push(buf);
    stderrBytes += buf.length;
    while (stderrBytes > WORKER_STDERR_MAX_BYTES && stderrChunks.length > 0) {
      const excess = stderrBytes - WORKER_STDERR_MAX_BYTES;
      const head = stderrChunks[0];
      if (head.length <= excess) {
        stderrChunks.shift();
        stderrBytes -= head.length;
      } else {
        stderrChunks[0] = head.subarray(excess);
        stderrBytes -= excess;
      }
    }
  };

  const readStderr = () => (stderrChunks.length === 0
    ? ""
    : Buffer.concat(stderrChunks, stderrBytes).toString("utf8"));

  const resetStderr = () => {
    stderrChunks = [];
    stderrBytes = 0;
  };

  const debugLog = (label, methodOrType) => {
    if (!debug) return;
    try {
      process.stderr.write(`[zy-mail:acp:${providerId}:${runId}] ${label}: ${String(methodOrType)}\n`);
    } catch {
      // Ignore debug write errors.
    }
  };

  child.stderr?.on("data", (chunk) => {
    appendStderr(chunk);
  });

  const handleSessionUpdate = (params) => {
    if (acpSessionId && params?.sessionId && params.sessionId !== acpSessionId) {
      return;
    }
    const update = params?.update;
    if (!update || typeof update !== "object") return;

    const updateType = update.sessionUpdate;
    if (params?._meta && debug) {
      debugLog("session_update_meta", updateType || "unknown");
    }

    if (updateType === "available_commands_update") {
      const commands = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      onAvailableCommandsUpdate?.(commands);
      activeTurnHooks?.onAvailableCommandsUpdate?.(commands);
      return;
    }

    if (!activeTurnHooks) return;

    if (updateType === "agent_message_chunk") {
      if (update.content?.type === "text" && typeof update.content.text === "string" && update.content.text.length > 0) {
        activeTurnHooks.onTextChunk?.(update.content.text);
      }
      return;
    }

    if (updateType === "tool_call") {
      activeTurnHooks.onRawToolCall?.(update);
      return;
    }

    if (updateType === "tool_call_update") {
      activeTurnHooks.onRawToolCallUpdate?.(update);
      return;
    }

    if (updateType === "usage_update") {
      activeTurnHooks.onUsageUpdate?.(update);
      return;
    }

    debugLog("session_update_other", updateType);
  };

  const stream = createFilteredAcpStream(child, {
    onSessionUpdate: handleSessionUpdate,
    onUnknownSessionUpdate: (updateType) => {
      debugLog("ignored_session_update", updateType);
    },
  });

  const app = new ClientApp({ name: "zy-mail" })
    .onRequest(CLIENT_METHODS.session_request_permission, (raw) => raw, async ({ params }) => {
      if (!activeTurnHooks?.onPermissionRequest) {
        return { outcome: { outcome: "cancelled" } };
      }
      const enrichedParams = activeTurnHooks.mergePermissionParams
        ? activeTurnHooks.mergePermissionParams(params)
        : params;
      return activeTurnHooks.onPermissionRequest(enrichedParams);
    })
    .onRequest("*", ({ method }) => {
      onUnauthorizedReverseCall?.(method);
      activeTurnHooks?.onUnauthorizedReverseCall?.(method);
      throw RequestError.methodNotFound(method);
    })
    .onNotification("*", ({ method }) => {
      debugLog("unknown_notification", method);
    });

  const connection = app.connect(stream);

  const exitPromise = new Promise((resolveExit) => {
    let resolved = false;
    let exitFallbackTimer = null;
    const handleDone = (code, signal) => {
      if (resolved) return;
      resolved = true;
      if (exitFallbackTimer) {
        clearTimeout(exitFallbackTimer);
        exitFallbackTimer = null;
      }
      alive = false;
      // Invariant: clear all worker-bound `allow_session` scopes immediately on exit.
      allowSessionScopes.clear();
      try {
        connection.close();
      } catch {
        // Ignore close errors.
      }
      onExit?.({ runId, providerId, code, signal, closedByClient });
      resolveExit({ code, signal });
    };
    child.once("close", (code, signal) => handleDone(code, signal));
    child.once("exit", (code, signal) => {
      if (resolved) return;
      // Fallback if grandchild processes keep stdio open after child exits.
      exitFallbackTimer = setTimeout(() => handleDone(code, signal), 100);
      exitFallbackTimer.unref?.();
    });
    child.once("error", () => handleDone(null, null));
  });

  async function waitForStderrFlushIfClosed(error, signal = null) {
    if (error instanceof WorkspaceError || error instanceof RequestError) return;
    if (signal?.aborted) return;
    if (alive && !connection?.signal?.aborted) return;
    if (stderrEnded) return;
    let flushTimer = null;
    let onAbort = null;
    const racers = [
      Promise.allSettled([exitPromise, stderrEndedPromise]),
      new Promise((resolveTimer) => {
        flushTimer = setTimeout(resolveTimer, 300);
        flushTimer.unref?.();
      }),
    ];
    if (signal) {
      racers.push(new Promise((resolveAbort) => {
        onAbort = resolveAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }));
    }
    await Promise.race(racers).finally(() => {
      if (flushTimer) clearTimeout(flushTimer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    });
  }

  async function initialize({ timeoutMs = HANDSHAKE_TIMEOUT_MS, signal = null } = {}) {
    if (signal?.aborted) {
      throw new WorkspaceError("AGENT_RUN_CANCELLED", "Agent run was cancelled", {
        status: 499,
        retryable: false,
      });
    }
    if (initialized) {
      return { loadSession, supportsResume };
    }
    if (!alive) {
      throw new WorkspaceError("AGENT_EXECUTION_FAILED", "ACP worker exited before initialize", {
        status: 500,
        retryable: true,
      });
    }
    try {
      const initRes = await withTimeout(
        connection.agent.request(AGENT_METHODS.initialize, lockedInitializeParams(appVersion)),
        timeoutMs,
        () => new WorkspaceError("AGENT_HANDSHAKE_TIMEOUT", "ACP initialize timed out", {
          status: 504,
          retryable: true,
        }),
        signal,
      );
      if (signal?.aborted) {
        throw new WorkspaceError("AGENT_RUN_CANCELLED", "Agent run was cancelled", {
          status: 499,
          retryable: false,
        });
      }
      initialized = true;
      loadSession = Boolean(initRes?.agentCapabilities?.loadSession);
      supportsResume = Boolean(initRes?.agentCapabilities?.sessionCapabilities?.resume);
      return {
        protocolVersion: initRes?.protocolVersion ?? PROTOCOL_VERSION,
        loadSession,
        supportsResume,
        agentInfo: initRes?.agentInfo ?? null,
      };
    } catch (error) {
      await waitForStderrFlushIfClosed(error, signal);
      throw classifyAcpError(error, readStderr(), { home });
    }
  }

  async function ensureSession({ existingSessionId = null, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal = null } = {}) {
    const assertNotAborted = () => {
      if (signal?.aborted) {
        throw new WorkspaceError("AGENT_RUN_CANCELLED", "Agent run was cancelled", {
          status: 499,
          retryable: false,
        });
      }
    };
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const remainingMs = () => {
      assertNotAborted();
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new WorkspaceError("AGENT_HANDSHAKE_TIMEOUT", "ACP session setup timed out", {
          status: 504,
          retryable: true,
        });
      }
      return rem;
    };

    assertNotAborted();
    if (!initialized) {
      await initialize({ timeoutMs: remainingMs(), signal });
    }
    assertNotAborted();
    if (acpSessionId) {
      return { sessionId: acpSessionId, sessionReset: false };
    }

    const assertAlive = () => {
      assertNotAborted();
      if (!alive) {
        throw classifyAcpError(new Error("ACP worker exited during session setup"), readStderr(), { home });
      }
    };

    if (existingSessionId) {
      if (supportsResume) {
        assertAlive();
        try {
          const resumed = await withTimeout(
            connection.agent.request(AGENT_METHODS.session_resume, {
              sessionId: existingSessionId,
              cwd,
              mcpServers: [],
            }),
            remainingMs(),
            () => new Error("session/resume timed out"),
            signal,
          );
          assertNotAborted();
          acpSessionId = resumed?.sessionId || existingSessionId;
          return { sessionId: acpSessionId, sessionReset: false };
        } catch (err) {
          if (signal?.aborted || (err instanceof WorkspaceError && err.code === "AGENT_RUN_CANCELLED")) {
            throw err;
          }
          // Fall through to session/load or session/new if worker is still alive.
        }
      }

      if (loadSession) {
        assertAlive();
        try {
          const loaded = await withTimeout(
            connection.agent.request(AGENT_METHODS.session_load, {
              sessionId: existingSessionId,
              cwd,
              mcpServers: [],
            }),
            remainingMs(),
            () => new Error("session/load timed out"),
            signal,
          );
          assertNotAborted();
          acpSessionId = loaded?.sessionId || existingSessionId;
          return { sessionId: acpSessionId, sessionReset: false };
        } catch (err) {
          if (signal?.aborted || (err instanceof WorkspaceError && err.code === "AGENT_RUN_CANCELLED")) {
            throw err;
          }
          // Fall through to session/new with sessionReset = true if worker is still alive.
        }
      }

      // Fallback to a brand-new ACP session; clear allow_session scopes.
      assertAlive();
      allowSessionScopes.clear();
      try {
        const fresh = await withTimeout(
          connection.agent.request(AGENT_METHODS.session_new, { cwd, mcpServers: [] }),
          remainingMs(),
          () => new WorkspaceError("AGENT_HANDSHAKE_TIMEOUT", "ACP session/new timed out", {
            status: 504,
            retryable: true,
          }),
          signal,
        );
        assertNotAborted();
        acpSessionId = fresh.sessionId;
        return { sessionId: acpSessionId, sessionReset: true };
      } catch (error) {
        await waitForStderrFlushIfClosed(error, signal);
        throw classifyAcpError(error, readStderr(), { home });
      }
    }

    // First turn (no previous sessionId).
    assertAlive();
    try {
      const created = await withTimeout(
        connection.agent.request(AGENT_METHODS.session_new, { cwd, mcpServers: [] }),
        remainingMs(),
        () => new WorkspaceError("AGENT_HANDSHAKE_TIMEOUT", "ACP session/new timed out", {
          status: 504,
          retryable: true,
        }),
        signal,
      );
      assertNotAborted();
      acpSessionId = created.sessionId;
      return { sessionId: acpSessionId, sessionReset: false };
    } catch (error) {
      await waitForStderrFlushIfClosed(error, signal);
      throw classifyAcpError(error, readStderr(), { home });
    }
  }

  async function runPromptTurn({
    promptText,
    turnIndex = 1,
    signal = null,
    onTextDelta = null,
    onToolCall = null,
    onToolResult = null,
    onPermissionRequest = null,
    onAvailableCommandsUpdate: turnCommandsCb = null,
    onUnauthorizedReverseCall: turnUnauthorizedCb = null,
  } = {}) {
    if (!acpSessionId) {
      throw new Error("ACP session must be established before runPromptTurn");
    }

    // Reset per-turn stderr ring buffer so prior turns cannot poison error classification.
    resetStderr();

    let assistantMarkdown = "";
    let pendingHighSurrogate = "";
    let lastUsage = null;
    let callSeq = 0;
    const toolCallsById = new Map();

    const extractDisplay = (update) => {
      const rawInput = update?.rawInput;
      if (typeof rawInput?.command === "string" && rawInput.command.trim()) {
        return sanitizeDisplayText(rawInput.command.trim(), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
      }
      if (Array.isArray(rawInput?.command) && rawInput.command.length > 0) {
        return sanitizeDisplayText(rawInput.command.join(" "), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
      }
      if (Array.isArray(rawInput?.argv) && rawInput.argv.length > 0) {
        return sanitizeDisplayText(rawInput.argv.join(" "), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
      }
      if (typeof rawInput?.cmd === "string" && rawInput.cmd.trim()) {
        return sanitizeDisplayText(rawInput.cmd.trim(), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
      }
      if (Array.isArray(rawInput?.cmd) && rawInput.cmd.length > 0) {
        return sanitizeDisplayText(rawInput.cmd.join(" "), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
      }
      if (Array.isArray(update?.locations) && update.locations.length > 0) {
        const joined = update.locations.map((l) => l?.path).filter(Boolean).join(", ");
        return sanitizeDisplayText(joined, { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
      }
      return sanitizeDisplayText(String(update?.title || ""), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
    };

    const mergeToolCallUpdateFields = (info, update) => {
      if (!info || !update) return;
      let displayChanged = false;
      if (isMeaningfulField(update.rawInput)) {
        info.rawInput = update.rawInput;
        displayChanged = true;
      }
      if (isMeaningfulField(update.kind)) {
        info.kind = update.kind;
      }
      if (isMeaningfulField(update.locations)) {
        info.locations = mergeToolCallArray(info.locations, update.locations);
        displayChanged = true;
      }
      if (isMeaningfulField(update.content)) {
        info.content = mergeToolCallArray(info.content, update.content);
      }
      if (typeof update.title === "string" && isMeaningfulField(update.title)) {
        info.title = sanitizeToolTitle(update.title, { home });
        displayChanged = true;
      }
      if (displayChanged) {
        info.commandDisplay = extractDisplay(info);
      }
    };

    const maybeEmitToolResult = (callId, update) => {
      const status = update?.status;
      if (status !== "completed" && status !== "failed") return;
      const info = toolCallsById.get(callId);
      if (info && info.resultEmitted) return;
      if (info) info.resultEmitted = true;
      const durationMs = info ? Math.max(0, Date.now() - info.startedAt) : 0;
      const ok = status === "completed";
      const summary = formatToolResultSummary(update.rawOutput, { ok, durationMs });
      onToolResult?.({
        callId,
        ok,
        durationMs,
        summary,
        toolInfo: info,
      });
    };

    const emitTextChunk = (delta, { finalFlush = false } = {}) => {
      let combined = pendingHighSurrogate + String(delta ?? "");
      pendingHighSurrogate = "";
      if (!combined) return;
      if (!finalFlush && isHighSurrogateCodeUnit(combined.charCodeAt(combined.length - 1))) {
        pendingHighSurrogate = combined.slice(-1);
        combined = combined.slice(0, -1);
      }
      if (!combined) return;
      const offset = assistantMarkdown.length;
      assistantMarkdown += combined;
      onTextDelta?.({ turnIndex, offset, delta: combined, assistantMarkdown });
    };

    activeTurnHooks = {
      onPermissionRequest,
      onAvailableCommandsUpdate: turnCommandsCb,
      onUnauthorizedReverseCall: turnUnauthorizedCb,
      mergePermissionParams(params) {
        const tc = params?.toolCall;
        const callId = tc?.toolCallId;
        if (!callId || !toolCallsById.has(callId)) return params;
        const cached = toolCallsById.get(callId);
        mergeToolCallUpdateFields(cached, tc);
        const mergedToolCall = {
          ...(isMeaningfulField(cached.title) ? { title: cached.title } : {}),
          ...(isMeaningfulField(cached.kind) ? { kind: cached.kind } : {}),
          ...(isMeaningfulField(cached.rawInput) ? { rawInput: cached.rawInput } : {}),
          ...Object.fromEntries(
            Object.entries(tc).filter(([, value]) => isMeaningfulField(value)),
          ),
          ...(isMeaningfulField(cached.locations) ? { locations: cached.locations } : {}),
          ...(isMeaningfulField(cached.content) ? { content: cached.content } : {}),
        };
        return {
          ...params,
          toolCall: mergedToolCall,
        };
      },
      onTextChunk(delta) {
        emitTextChunk(delta, { finalFlush: false });
      },
      onUsageUpdate(update) {
        if (!update || typeof update !== "object") return;
        const normalized = {};
        if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
          normalized.used = update.used;
        }
        if (typeof update.size === "number" && Number.isFinite(update.size) && update.size >= 0) {
          normalized.size = update.size;
        }
        if (update.cost !== undefined && update.cost !== null) {
          normalized.cost = update.cost;
        }
        if (Object.keys(normalized).length > 0) {
          lastUsage = { ...(lastUsage || {}), ...normalized };
        }
      },
      onRawToolCall(update) {
        const callId = String(update.toolCallId || `t${turnIndex}_call_${++callSeq}`);
        if (!toolCallsById.has(callId)) {
          const info = {
            callId,
            startedAt: Date.now(),
            title: sanitizeToolTitle(update.title, { home }),
            commandDisplay: extractDisplay(update),
            rawInput: isMeaningfulField(update.rawInput) ? update.rawInput : null,
            kind: isMeaningfulField(update.kind) ? update.kind : null,
            locations: isMeaningfulField(update.locations) ? update.locations : null,
            content: isMeaningfulField(update.content) ? update.content : null,
            resultEmitted: false,
          };
          toolCallsById.set(callId, info);
          onToolCall?.(info);
        } else {
          mergeToolCallUpdateFields(toolCallsById.get(callId), update);
        }
        maybeEmitToolResult(callId, update);
      },
      onRawToolCallUpdate(update) {
        const callId = String(update.toolCallId || "");
        if (!callId) return;
        if (!toolCallsById.has(callId)) {
          const info = {
            callId,
            startedAt: Date.now(),
            title: sanitizeToolTitle(update.title, { home }),
            commandDisplay: extractDisplay(update),
            rawInput: isMeaningfulField(update.rawInput) ? update.rawInput : null,
            kind: isMeaningfulField(update.kind) ? update.kind : null,
            locations: isMeaningfulField(update.locations) ? update.locations : null,
            content: isMeaningfulField(update.content) ? update.content : null,
            resultEmitted: false,
          };
          toolCallsById.set(callId, info);
          onToolCall?.(info);
        } else {
          mergeToolCallUpdateFields(toolCallsById.get(callId), update);
        }
        maybeEmitToolResult(callId, update);
      },
    };

    try {
      const response = await connection.agent.request(AGENT_METHODS.session_prompt, {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text: String(promptText ?? "") }],
      });
      if (pendingHighSurrogate) {
        emitTextChunk("", { finalFlush: true });
      }
      const normalizedUsage = normalizeUsage(response?.usage)
        ?? (typeof lastUsage?.used === "number" && Number.isFinite(lastUsage.used) && lastUsage.used >= 0
          ? { totalTokens: lastUsage.used }
          : null);
      return {
        stopReason: response?.stopReason ?? "end_turn",
        usage: normalizedUsage,
        assistantMarkdown,
      };
    } catch (error) {
      if (pendingHighSurrogate) {
        emitTextChunk("", { finalFlush: true });
      }
      await waitForStderrFlushIfClosed(error, signal);
      throw classifyAcpError(error, readStderr(), { home });
    } finally {
      activeTurnHooks = null;
    }
  }

  async function sendCancel() {
    if (!alive || !acpSessionId) return;
    try {
      await connection.agent.notify(AGENT_METHODS.session_cancel, {
        sessionId: acpSessionId,
      });
    } catch {
      // Ignore cancel send errors on closing streams.
    }
  }

  async function close({ graceMs = processKillGraceMs } = {}) {
    closedByClient = true;
    allowSessionScopes.clear();
    try {
      connection.close();
    } catch {
      // Ignore close errors.
    }
    await terminateProcessTree(child, { graceMs, platform });
    const waitMs = Math.min(Math.max(1, graceMs) + 500, 1500);
    let closeTimer = null;
    await Promise.race([
      exitPromise,
      new Promise((resolveTimer) => {
        closeTimer = setTimeout(resolveTimer, waitMs);
        closeTimer.unref?.();
      }),
    ]).finally(() => {
      if (closeTimer) clearTimeout(closeTimer);
    });
  }

  return {
    runId,
    providerId,
    cwd,
    child,
    allowSessionScopes,
    get binaryPath() {
      return binary;
    },
    get binaryMtimeMs() {
      return binaryMtimeMs;
    },
    get pid() {
      return child.pid ?? null;
    },
    get alive() {
      return alive;
    },
    get acpSessionId() {
      return acpSessionId;
    },
    get loadSession() {
      return loadSession;
    },
    get supportsResume() {
      return supportsResume;
    },
    get stderr() {
      return readStderr();
    },
    initialize,
    ensureSession,
    runPromptTurn,
    sendCancel,
    close,
  };
}
