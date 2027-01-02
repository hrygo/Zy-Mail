#!/usr/bin/env node
/**
 * Standalone Mock ACP v1 Agent (JSON-RPC 2.0 over NDJSON stdio).
 *
 * Wire-compatible with `@agentclientprotocol/sdk@2.16.1` (`ClientSideConnection` + `ndJsonStream`)
 * using only Node.js built-ins so Wave 0 tests have zero external dependency and can inject
 * edge-case / negative protocol frames.
 *
 * Configuration:
 *   - `MOCK_ACP_SCENARIO` env var (JSON string) or `--scenario <json>`
 *   - `MOCK_ACP_SCENARIO_FILE` env var (path to JSON file) or `--scenario-file <path>`
 *   - `MOCK_ACP_AUDIT_FILE` env var (path to JSONL audit log) or `--audit-file <path>`
 *
 * Extra CLI flags (such as `--acp`, `acp`) are accepted and logged in the startup audit entry
 * so this script can impersonate `codebuddy --acp`, `codebuddy-acp-server`, `codex-acp`,
 * `claude-agent-acp`, `agy acp`, or `opencode acp`.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

export const MOCK_ACP_AGENT_PATH = fileURLToPath(import.meta.url);

export const DEFAULT_PERMISSION_OPTIONS = Object.freeze([
  Object.freeze({ optionId: "opt_allow_once", name: "Allow once", kind: "allow_once" }),
  Object.freeze({ optionId: "opt_allow_always", name: "Allow always", kind: "allow_always" }),
  Object.freeze({ optionId: "opt_reject_once", name: "Reject once", kind: "reject_once" }),
  Object.freeze({ optionId: "opt_reject_always", name: "Reject always", kind: "reject_always" }),
]);

export const FORBIDDEN_PERMISSION_KINDS = new Set(["allow_always", "reject_always"]);

const VALID_TURN_SCENARIO_KEYS = new Set([
  "allowFlatCancelled",
  "authErrorCode",
  "authErrorMessage",
  "authRequired",
  "availableCommands",
  "availableCommandsDelayMs",
  "chunkCodePoints",
  "chunkDelayMs",
  "chunks",
  "codebuddyMeta",
  "concurrentPermissions",
  "delayBeforeEndMs",
  "echoPrompt",
  "execCommands",
  "hang",
  "permissions",
  "preChunks",
  "privateMetaEvents",
  "stopReason",
  "strictPermissionValidation",
  "text",
  "toolCalls",
  "unauthorizedCalls",
  "usage",
  "usageUpdate",
  "writeFiles",
]);

const VALID_ROOT_SCENARIO_KEYS = new Set([
  ...VALID_TURN_SCENARIO_KEYS,
  "agentCapabilities",
  "agentInfo",
  "auditFile",
  "authMethods",
  "authRequiredOn",
  "availableCommandsOnNew",
  "configOptions",
  "hangOnInitialize",
  "hangOnSessionNew",
  "ignoreSigterm",
  "loadSession",
  "mode",
  "outdatedBinary",
  "rejectSessionLoad",
  "rejectSessionResume",
  "sessionId",
  "startupDelayMs",
  "strictInitialize",
  "supportsResume",
  "turns",
  "versionOutput",
]);

function assertValidScenarioKeys(scenario) {
  if (!scenario || typeof scenario !== "object" || Array.isArray(scenario)) {
    throw new Error("Mock ACP scenario must be a plain JSON object");
  }
  const unknownRoot = Object.keys(scenario).filter((key) => !VALID_ROOT_SCENARIO_KEYS.has(key));
  if (unknownRoot.length > 0) {
    throw new Error(`Unknown mock ACP scenario key(s): ${unknownRoot.join(", ")}`);
  }
  if (Array.isArray(scenario.turns)) {
    scenario.turns.forEach((turn, idx) => {
      if (!turn || typeof turn !== "object" || Array.isArray(turn)) {
        throw new Error(`Mock ACP scenario turns[${idx}] must be an object`);
      }
      const unknownTurn = Object.keys(turn).filter((key) => !VALID_TURN_SCENARIO_KEYS.has(key));
      if (unknownTurn.length > 0) {
        throw new Error(`Unknown mock ACP turn[${idx}] key(s): ${unknownTurn.join(", ")}`);
      }
    });
  }
}

/**
 * Parse a JSONL audit log written by `mock-acp-agent.js`.
 * @param {string} auditFilePath
 * @returns {Array<Record<string, unknown>>}
 */
export function readMockAcpAudit(auditFilePath) {
  if (!auditFilePath || !existsSync(auditFilePath)) return [];
  const raw = readFileSync(auditFilePath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function hasId(msg) {
  return Boolean(msg && typeof msg === "object" && Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined);
}

function parseCliArgs(argv) {
  const result = {
    scenarioJson: null,
    scenarioFile: null,
    auditFile: null,
    versionRequested: false,
    rawArgs: [...argv],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--scenario" && i + 1 < argv.length) {
      result.scenarioJson = argv[++i];
    } else if (arg.startsWith("--scenario=")) {
      result.scenarioJson = arg.slice("--scenario=".length);
    } else if (arg === "--scenario-file" && i + 1 < argv.length) {
      result.scenarioFile = argv[++i];
    } else if (arg.startsWith("--scenario-file=")) {
      result.scenarioFile = arg.slice("--scenario-file=".length);
    } else if (arg === "--audit-file" && i + 1 < argv.length) {
      result.auditFile = argv[++i];
    } else if (arg.startsWith("--audit-file=")) {
      result.auditFile = arg.slice("--audit-file=".length);
    } else if (arg === "--version" || arg === "-V") {
      result.versionRequested = true;
    }
  }
  return result;
}

function loadConfig(argv, env) {
  const cli = parseCliArgs(argv);
  const auditFile = cli.auditFile || env.MOCK_ACP_AUDIT_FILE || null;
  let scenario = {};

  const scenarioFile = cli.scenarioFile || env.MOCK_ACP_SCENARIO_FILE || null;
  if (scenarioFile) {
    scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));
  }
  const scenarioJson = cli.scenarioJson || env.MOCK_ACP_SCENARIO || null;
  if (scenarioJson) {
    scenario = { ...scenario, ...JSON.parse(scenarioJson) };
  }
  if (!auditFile && typeof scenario.auditFile === "string" && scenario.auditFile) {
    assertValidScenarioKeys(scenario);
    return { scenario, auditFile: scenario.auditFile, cli };
  }
  assertValidScenarioKeys(scenario);
  return { scenario, auditFile, cli };
}

function splitByCodePoints(text, chunkSize) {
  const codePoints = Array.from(String(text));
  if (!chunkSize || chunkSize <= 0 || chunkSize >= codePoints.length) {
    return codePoints.length > 0 ? [codePoints.join("")] : [];
  }
  const chunks = [];
  for (let i = 0; i < codePoints.length; i += chunkSize) {
    chunks.push(codePoints.slice(i, i + chunkSize).join(""));
  }
  return chunks;
}

function extractPromptText(params) {
  if (!params || !Array.isArray(params.prompt)) return "";
  return params.prompt
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function validateInitializeParams(params) {
  const violations = [];
  const protocolVersionOk = params?.protocolVersion === 1;
  if (!protocolVersionOk) {
    violations.push(`protocolVersion must be 1, got ${JSON.stringify(params?.protocolVersion)}`);
  }
  const caps = params?.clientCapabilities;
  const fsReadTextFileDisabled = caps?.fs?.readTextFile === false;
  const fsWriteTextFileDisabled = caps?.fs?.writeTextFile === false;
  const terminalDisabled = caps?.terminal === false;
  if (!fsReadTextFileDisabled) {
    violations.push(`clientCapabilities.fs.readTextFile must be false, got ${JSON.stringify(caps?.fs?.readTextFile)}`);
  }
  if (!fsWriteTextFileDisabled) {
    violations.push(`clientCapabilities.fs.writeTextFile must be false, got ${JSON.stringify(caps?.fs?.writeTextFile)}`);
  }
  if (!terminalDisabled) {
    violations.push(`clientCapabilities.terminal must be false, got ${JSON.stringify(caps?.terminal)}`);
  }
  return {
    protocolVersionOk,
    fsReadTextFileDisabled,
    fsWriteTextFileDisabled,
    terminalDisabled,
    clientCapabilitiesLocked: fsReadTextFileDisabled && fsWriteTextFileDisabled && terminalDisabled,
    valid: violations.length === 0,
    violations,
  };
}

function validatePermissionResponse(rawResult, options, { allowFlatCancelled = false } = {}) {
  const violations = [];
  if (!rawResult || typeof rawResult !== "object") {
    violations.push("PERMISSION_RESPONSE_NOT_OBJECT");
    return {
      schemaValid: false,
      standardV1Shape: false,
      decision: "invalid",
      optionId: null,
      optionKind: null,
      forbidden: false,
      violations,
    };
  }

  // Shorthand / flat `{ outcome: "cancelled" }` compatibility check
  if (rawResult.outcome === "cancelled") {
    if (!allowFlatCancelled) {
      violations.push("FLAT_CANCELLED_DISALLOWED");
    }
    return {
      schemaValid: allowFlatCancelled,
      standardV1Shape: false,
      decision: "cancelled",
      optionId: null,
      optionKind: null,
      forbidden: false,
      violations,
    };
  }

  const inner = rawResult.outcome;
  if (!inner || typeof inner !== "object") {
    violations.push("MISSING_OUTCOME_OBJECT");
    return {
      schemaValid: false,
      standardV1Shape: false,
      decision: "invalid",
      optionId: null,
      optionKind: null,
      forbidden: false,
      violations,
    };
  }

  if (inner.outcome === "cancelled") {
    return {
      schemaValid: true,
      standardV1Shape: true,
      decision: "cancelled",
      optionId: null,
      optionKind: null,
      forbidden: false,
      violations,
    };
  }

  if (inner.outcome === "selected" && typeof inner.optionId === "string" && inner.optionId.length > 0) {
    const matched = options.find((opt) => opt.optionId === inner.optionId) || null;
    if (!matched) {
      violations.push(`UNKNOWN_OPTION_ID:${inner.optionId}`);
      return {
        schemaValid: false,
        standardV1Shape: true,
        decision: "selected",
        optionId: inner.optionId,
        optionKind: null,
        forbidden: false,
        violations,
      };
    }
    const forbidden = FORBIDDEN_PERMISSION_KINDS.has(matched.kind);
    if (forbidden) {
      violations.push(`FORBIDDEN_PERMISSION_KIND:${matched.kind}`);
    }
    return {
      schemaValid: true,
      standardV1Shape: true,
      decision: "selected",
      optionId: matched.optionId,
      optionKind: matched.kind,
      forbidden,
      violations,
    };
  }

  violations.push(`INVALID_OUTCOME_VALUE:${JSON.stringify(inner)}`);
  return {
    schemaValid: false,
    standardV1Shape: false,
    decision: "invalid",
    optionId: null,
    optionKind: null,
    forbidden: false,
    violations,
  };
}

function sleepAbortable(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function execLocalCommand(spec, defaultCwd) {
  return new Promise((resolveExec) => {
    const command = spec.command;
    const args = Array.isArray(spec.args) ? spec.args : [];
    const cwd = spec.cwd ? (isAbsolute(spec.cwd) ? spec.cwd : resolve(defaultCwd, spec.cwd)) : defaultCwd;
    const env = spec.env ? { ...process.env, ...spec.env } : { ...process.env };
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveExec(result);
    };

    if (spec.timeoutMs && spec.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish({ ok: false, exitCode: null, signal: "SIGKILL", timedOut: true, stdout, stderr });
      }, spec.timeoutMs);
    }

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish({ ok: false, exitCode: null, signal: null, error: err.message, stdout, stderr });
    });
    child.on("close", (code, signal) => {
      finish({ ok: code === 0, exitCode: code, signal, stdout, stderr });
    });
  });
}

function writeLocalFile(spec, defaultCwd) {
  const targetPath = isAbsolute(spec.path) ? spec.path : resolve(defaultCwd, spec.path);
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, String(spec.content ?? ""), "utf8");
  return { ok: true, path: targetPath, bytes: Buffer.byteLength(String(spec.content ?? ""), "utf8") };
}

function startMockAcpAgent() {
  const { scenario, auditFile, cli } = loadConfig(process.argv.slice(2), process.env);

  function recordAudit(entry) {
    if (!auditFile) return;
    mkdirSync(dirname(resolve(auditFile)), { recursive: true });
    appendFileSync(
      auditFile,
      `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...entry })}\n`,
      "utf8",
    );
  }

  recordAudit({
    type: "startup",
    argv: cli.rawArgs,
    cwd: process.cwd(),
    envSummary: {
      hasZymailHome: Boolean(process.env.ZYMAIL_HOME),
      zymailCaller: process.env.ZYMAIL_CALLER || null,
      zymailAgentRunId: process.env.ZYMAIL_AGENT_RUN_ID || null,
      zymailAgentTransport: process.env.ZYMAIL_AGENT_TRANSPORT || null,
    },
  });

  if (scenario.ignoreSigterm === true) {
    process.on("SIGTERM", () => {
      recordAudit({ type: "signal", signal: "SIGTERM", ignored: true });
    });
  }

  // Handle outdated_binary simulation immediately on startup
  const outdated = scenario.outdatedBinary || scenario.mode === "outdated_binary";
  if (outdated) {
    const exitCode = typeof outdated === "object" && Number.isInteger(outdated.exitCode) ? outdated.exitCode : 2;
    const stderrMsg =
      typeof outdated === "object" && typeof outdated.stderr === "string"
        ? outdated.stderr
        : "error: unknown option '--acp' (ACP subcommand 'acp' is not supported by this binary version)\n";
    recordAudit({ type: "outdated_binary", exitCode, stderr: stderrMsg });
    process.stderr.write(stderrMsg.endsWith("\n") ? stderrMsg : `${stderrMsg}\n`);
    process.exit(exitCode);
  }

  // Support `--version` probe if requested
  if (cli.versionRequested) {
    const versionText = typeof scenario.versionOutput === "string" ? scenario.versionOutput : "mock-acp-agent 1.0.0\n";
    recordAudit({ type: "version_probe", output: versionText });
    process.stdout.write(versionText.endsWith("\n") ? versionText : `${versionText}\n`);
    process.exit(0);
  }

  let nextClientReqId = 1;
  let nextSessionSeq = 0;
  let nextToolCallSeq = 0;

  /** @type {Map<string|number, { resolve: Function, reject: Function, method: string }>} */
  const pendingClientRequests = new Map();

  /** @type {Map<string, { sessionId: string, cwd: string, turnCount: number, activePrompt: { abortController: AbortController, hang: boolean } | null }>} */
  const sessions = new Map();

  function sendJson(message) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  function sendResult(id, result) {
    recordAudit({ type: "response_sent", id, result });
    sendJson({ id, result });
  }

  function sendError(id, code, message, data) {
    const error = data === undefined ? { code, message } : { code, message, data };
    recordAudit({ type: "error_sent", id, error });
    sendJson({ id, error });
  }

  function sendNotification(method, params) {
    recordAudit({ type: "notification_sent", method, params });
    sendJson({ method, params });
  }

  function sendClientRequest(method, params, { signal } = {}) {
    const id = `agent_req_${nextClientReqId++}`;
    recordAudit({ type: "client_request_sent", id, method, params });
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const cleanup = () => {
        pendingClientRequests.delete(id);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise({ aborted: true, result: null, error: null });
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      pendingClientRequests.set(id, {
        method,
        resolve: (response) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise(response);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectPromise(err);
        },
      });
      sendJson({ id, method, params });
    });
  }

  function resolveTurnConfig(turnNumber) {
    if (Array.isArray(scenario.turns) && scenario.turns.length > 0) {
      const idx = Math.min(turnNumber - 1, scenario.turns.length - 1);
      return { ...scenario, ...scenario.turns[idx] };
    }
    return scenario;
  }

  async function runSinglePermission(session, permSpec, signal, turnCfg) {
    const toolCallId = permSpec.toolCallId || `call_${++nextToolCallSeq}`;
    const options = Array.isArray(permSpec.options) && permSpec.options.length > 0
      ? permSpec.options
      : DEFAULT_PERMISSION_OPTIONS.map((o) => ({ ...o }));
    const toolCall = {
      toolCallId,
      ...(permSpec.omitTitle ? {} : { title: permSpec.title || "Execute command" }),
      kind: permSpec.kind || "execute",
      status: permSpec.status || "pending",
      ...(permSpec.rawInput !== undefined ? { rawInput: permSpec.rawInput } : {}),
      ...(permSpec.locations !== undefined ? { locations: permSpec.locations } : {}),
    };

    if (permSpec.emitToolCall) {
      sendNotification("session/update", {
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "tool_call",
          ...toolCall,
        },
      });
    }

    const permissionToolCall = permSpec.sparsePermissionToolCall
      ? { toolCallId }
      : toolCall;

    const rpcResponse = await sendClientRequest(
      "session/request_permission",
      {
        sessionId: session.sessionId,
        toolCall: permissionToolCall,
        options,
      },
      { signal },
    );

    if (rpcResponse.aborted) {
      recordAudit({
        type: "permission_response",
        toolCallId,
        aborted: true,
        decision: "cancelled",
        forbidden: false,
        violations: [],
      });
      return { toolCallId, allowed: false, decision: "cancelled", aborted: true, validation: null };
    }

    if (rpcResponse.error) {
      recordAudit({
        type: "permission_response",
        toolCallId,
        rawError: rpcResponse.error,
        schemaValid: false,
        standardV1Shape: false,
        decision: "error",
        forbidden: false,
        violations: [`JSON_RPC_ERROR:${rpcResponse.error.code}`],
      });
      return {
        toolCallId,
        allowed: false,
        decision: "error",
        error: rpcResponse.error,
        validation: { schemaValid: false, forbidden: false, violations: [`JSON_RPC_ERROR:${rpcResponse.error.code}`] },
      };
    }

    const validation = validatePermissionResponse(rpcResponse.result, options, {
      allowFlatCancelled: turnCfg.allowFlatCancelled === true,
    });

    recordAudit({
      type: "permission_response",
      toolCallId,
      rawResult: rpcResponse.result,
      ...validation,
    });

    const allowed = validation.schemaValid && !validation.forbidden && validation.optionKind === "allow_once";

    let execResult = null;
    if (allowed && permSpec.exec) {
      if (permSpec.exec.type === "writeFile") {
        execResult = writeLocalFile(permSpec.exec, session.cwd);
      } else if (permSpec.exec.type === "command") {
        execResult = await execLocalCommand(permSpec.exec, session.cwd);
      }
      recordAudit({ type: "exec_result", toolCallId, exec: permSpec.exec, result: execResult });
    }

    if (permSpec.emitToolCall) {
      const finalStatus = allowed && (!execResult || execResult.ok) ? "completed" : "failed";
      sendNotification("session/update", {
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: finalStatus,
          ...(execResult ? { rawOutput: execResult } : {}),
        },
      });
    }

    return {
      toolCallId,
      allowed,
      decision: validation.decision,
      optionId: validation.optionId,
      optionKind: validation.optionKind,
      forbidden: validation.forbidden,
      validation,
      execResult,
    };
  }

  async function handleInitialize(id, params) {
    const validation = validateInitializeParams(params);
    recordAudit({ type: "initialize", params, validation });

    if (scenario.hangOnInitialize) {
      return;
    }

    if (scenario.startupDelayMs > 0) {
      await sleepAbortable(scenario.startupDelayMs, null);
    }

    if (scenario.authRequired === true || scenario.authRequiredOn === "initialize") {
      sendError(
        id,
        scenario.authErrorCode ?? -32000,
        scenario.authErrorMessage || "Authentication required: not logged in",
        { reason: "auth_required" },
      );
      return;
    }

    const strictInitialize = scenario.strictInitialize !== false;
    if (strictInitialize && !validation.valid) {
      sendError(id, -32602, `Invalid initialize params: ${validation.violations.join("; ")}`, {
        violations: validation.violations,
      });
      return;
    }

    const loadSession = scenario.loadSession !== undefined ? Boolean(scenario.loadSession) : true;
    const supportsResume = scenario.supportsResume !== undefined ? Boolean(scenario.supportsResume) : true;
    const defaultAgentCapabilities = {
      loadSession,
      ...(supportsResume ? { sessionCapabilities: { resume: {} } } : {}),
    };
    const agentCapabilities = scenario.agentCapabilities
      ? { ...defaultAgentCapabilities, ...scenario.agentCapabilities }
      : defaultAgentCapabilities;

    sendResult(id, {
      protocolVersion: 1,
      agentInfo: scenario.agentInfo || { name: "mock-acp-agent", version: "1.0.0" },
      agentCapabilities,
      authMethods: Array.isArray(scenario.authMethods) ? scenario.authMethods : [],
    });
  }

  async function handleSessionNew(id, params) {
    recordAudit({ type: "session/new", params });
    if (scenario.hangOnSessionNew) {
      return;
    }
    if (scenario.authRequiredOn === "session/new") {
      sendError(
        id,
        scenario.authErrorCode ?? -32000,
        scenario.authErrorMessage || "Authentication required: unauthorized",
        { reason: "auth_required" },
      );
      return;
    }

    const sessionId =
      typeof scenario.sessionId === "string" && !sessions.has(scenario.sessionId)
        ? scenario.sessionId
        : `sess_mock_${++nextSessionSeq}`;
    const cwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : process.cwd();
    sessions.set(sessionId, { sessionId, cwd, turnCount: 0, activePrompt: null });

    const result = {
      sessionId,
      ...(Array.isArray(scenario.configOptions) ? { configOptions: scenario.configOptions } : {}),
    };
    sendResult(id, result);

    if (scenario.availableCommandsOnNew) {
      const cfg =
        typeof scenario.availableCommandsOnNew === "object" && !Array.isArray(scenario.availableCommandsOnNew)
          ? scenario.availableCommandsOnNew
          : { commands: Array.isArray(scenario.availableCommandsOnNew) ? scenario.availableCommandsOnNew : null, delayMs: 10 };
      const delayMs = cfg.delayMs ?? 10;
      const availableCommands = Array.isArray(cfg.commands)
        ? cfg.commands
        : [{ name: "zy-mail", description: "Coremail email operations via zy-mail CLI" }];
      setTimeout(() => {
        sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands,
          },
        });
      }, delayMs).unref?.();
    }
  }

  async function handleSessionLoad(id, params) {
    recordAudit({ type: "session/load", params });
    if (scenario.rejectSessionLoad) {
      const cfg = typeof scenario.rejectSessionLoad === "object" ? scenario.rejectSessionLoad : {};
      sendError(id, cfg.code ?? -32002, cfg.message || "Session load failed: session not found");
      return;
    }
    const sessionId = params?.sessionId || `sess_loaded_${++nextSessionSeq}`;
    const cwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : process.cwd();
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, { sessionId, cwd, turnCount: 0, activePrompt: null });
    } else {
      sessions.get(sessionId).cwd = cwd;
    }
    sendResult(id, { sessionId });
  }

  async function handleSessionResume(id, params) {
    recordAudit({ type: "session/resume", params });
    if (scenario.rejectSessionResume) {
      const cfg = typeof scenario.rejectSessionResume === "object" ? scenario.rejectSessionResume : {};
      sendError(id, cfg.code ?? -32601, cfg.message || "Method not found: session/resume");
      return;
    }
    const sessionId = params?.sessionId || `sess_resumed_${++nextSessionSeq}`;
    const cwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : process.cwd();
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, { sessionId, cwd, turnCount: 0, activePrompt: null });
    } else {
      sessions.get(sessionId).cwd = cwd;
    }
    sendResult(id, { sessionId });
  }

  async function handleSessionPrompt(id, params) {
    const sessionId = params?.sessionId;
    const promptText = extractPromptText(params);
    recordAudit({ type: "session/prompt", sessionId, promptText, params });

    let session = sessions.get(sessionId);
    if (!session) {
      sendError(id, -32602, `Unknown sessionId: ${String(sessionId)}`);
      return;
    }

    session.turnCount += 1;
    const turnCfg = resolveTurnConfig(session.turnCount);

    if (turnCfg.authRequired === true && scenario.authRequiredOn !== "initialize" && scenario.authRequiredOn !== "session/new") {
      sendError(
        id,
        turnCfg.authErrorCode ?? -32000,
        turnCfg.authErrorMessage || "Authentication required: login required",
        { reason: "auth_required" },
      );
      return;
    }
    if (scenario.authRequiredOn === "session/prompt") {
      sendError(
        id,
        scenario.authErrorCode ?? -32000,
        scenario.authErrorMessage || "Authentication required: login required",
        { reason: "auth_required" },
      );
      return;
    }

    const abortController = new AbortController();
    const { signal } = abortController;
    const hang = Boolean(turnCfg.hang);
    session.activePrompt = { abortController, hang };

    const checkStrictPermissionViolation = (res) => {
      if (turnCfg.strictPermissionValidation === false) return null;
      if (res?.validation && (res.validation.forbidden || !res.validation.schemaValid)) {
        return res.validation;
      }
      return null;
    };

    try {
      // 1. Optional async available_commands_update during prompt
      if (turnCfg.availableCommands) {
        const availableCommands = Array.isArray(turnCfg.availableCommands)
          ? turnCfg.availableCommands
          : [{ name: "zy-mail", description: "Coremail email operations via zy-mail CLI" }];
        if (turnCfg.availableCommandsDelayMs > 0) {
          await sleepAbortable(turnCfg.availableCommandsDelayMs, signal);
        }
        if (!signal.aborted) {
          sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands,
            },
          });
        }
      }

      // 2. Optional private extension frames (`_meta["codebuddy.ai/*"]`)
      const privateMetaEvents = Array.isArray(turnCfg.privateMetaEvents)
        ? turnCfg.privateMetaEvents
        : turnCfg.codebuddyMeta
          ? [turnCfg.codebuddyMeta]
          : [];
      for (const metaEvent of privateMetaEvents) {
        if (signal.aborted) break;
        const metaPayload =
          metaEvent && typeof metaEvent === "object" && metaEvent._meta
            ? metaEvent._meta
            : { "codebuddy.ai/teamUpdate": metaEvent };
        sendNotification("session/update", {
          sessionId,
          _meta: metaPayload,
          update: {
            sessionUpdate: metaEvent?.sessionUpdate || "agent_thought_chunk",
            content: { type: "text", text: "" },
            _meta: metaPayload,
          },
        });
      }

      // 3. Optional pre-tool chunks
      if (Array.isArray(turnCfg.preChunks)) {
        for (const chunk of turnCfg.preChunks) {
          if (signal.aborted) break;
          sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: String(chunk) },
            },
          });
          if (turnCfg.chunkDelayMs > 0) {
            await sleepAbortable(turnCfg.chunkDelayMs, signal);
          }
        }
      }

      // 4. Optional reverse unauthorized client calls (e.g. fs/read_text_file, terminal/create)
      if (Array.isArray(turnCfg.unauthorizedCalls)) {
        for (const callSpec of turnCfg.unauthorizedCalls) {
          if (signal.aborted) break;
          const callParams = { sessionId, ...(callSpec.params || {}) };
          const rpcResp = await sendClientRequest(callSpec.method, callParams, { signal });
          const rejectedWithMethodNotFound = rpcResp?.error?.code === -32601;
          const unexpectedSuccess = !rpcResp?.aborted && !rpcResp?.error;
          recordAudit({
            type: "unauthorized_call_result",
            method: callSpec.method,
            params: callParams,
            rejectedWithMethodNotFound,
            unexpectedSuccess,
            error: rpcResp?.error || null,
            result: rpcResp?.result ?? null,
            aborted: Boolean(rpcResp?.aborted),
          });
        }
      }

      // 5. Optional concurrent permission requests
      if (Array.isArray(turnCfg.concurrentPermissions) && turnCfg.concurrentPermissions.length > 0 && !signal.aborted) {
        const results = await Promise.all(
          turnCfg.concurrentPermissions.map((permSpec) => runSinglePermission(session, permSpec, signal, turnCfg)),
        );
        for (const res of results) {
          const violation = checkStrictPermissionViolation(res);
          if (violation) {
            sendError(id, -32010, `Permission response validation failed: ${violation.violations.join("; ")}`, {
              toolCallId: res.toolCallId,
              optionId: res.optionId,
              optionKind: res.optionKind,
              violations: violation.violations,
            });
            return;
          }
        }
      }

      // 6. Optional sequential permission requests
      if (Array.isArray(turnCfg.permissions)) {
        for (const permSpec of turnCfg.permissions) {
          if (signal.aborted) break;
          const res = await runSinglePermission(session, permSpec, signal, turnCfg);
          const violation = checkStrictPermissionViolation(res);
          if (violation) {
            sendError(id, -32010, `Permission response validation failed: ${violation.violations.join("; ")}`, {
              toolCallId: res.toolCallId,
              optionId: res.optionId,
              optionKind: res.optionKind,
              violations: violation.violations,
            });
            return;
          }
        }
      }

      // 7. Optional tool_call + optional permission + optional exec + tool_call_update
      if (Array.isArray(turnCfg.toolCalls)) {
        for (const tc of turnCfg.toolCalls) {
          if (signal.aborted) break;
          const toolCallId = tc.toolCallId || `call_${++nextToolCallSeq}`;
          sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId,
              ...(tc.omitTitle ? {} : { title: tc.title || "Tool call" }),
              kind: tc.kind || "execute",
              status: "pending",
              ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
              ...(tc.locations !== undefined ? { locations: tc.locations } : {}),
            },
          });

          let allowed = true;
          if (tc.requirePermission) {
            const permSpec =
              typeof tc.requirePermission === "object"
                ? { ...tc, ...tc.requirePermission, toolCallId, emitToolCall: false, exec: undefined }
                : { ...tc, toolCallId, emitToolCall: false, exec: undefined };
            const permRes = await runSinglePermission(session, permSpec, signal, turnCfg);
            const violation = checkStrictPermissionViolation(permRes);
            if (violation) {
              sendError(id, -32010, `Permission response validation failed: ${violation.violations.join("; ")}`, {
                toolCallId,
                optionId: permRes.optionId,
                optionKind: permRes.optionKind,
                violations: violation.violations,
              });
              return;
            }
            allowed = permRes.allowed;
          }

          if (signal.aborted) break;

          if (tc.delayMs > 0) {
            await sleepAbortable(tc.delayMs, signal);
          }
          if (signal.aborted) break;

          let execResult = null;
          if (allowed && tc.exec) {
            if (tc.exec.type === "writeFile") {
              execResult = writeLocalFile(tc.exec, session.cwd);
            } else if (tc.exec.type === "command") {
              execResult = await execLocalCommand(tc.exec, session.cwd);
            }
            recordAudit({ type: "exec_result", toolCallId, exec: tc.exec, result: execResult });
          }

          const finalStatus =
            !allowed
              ? "failed"
              : tc.finalStatus || (execResult ? (execResult.ok ? "completed" : "failed") : "completed");

          sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: finalStatus,
              ...(tc.rawOutput !== undefined
                ? { rawOutput: tc.rawOutput }
                : execResult
                  ? { rawOutput: execResult }
                  : {}),
            },
          });
        }
      }

      // 8. Optional standalone file writes in session cwd
      if (Array.isArray(turnCfg.writeFiles) && !signal.aborted) {
        for (const fileSpec of turnCfg.writeFiles) {
          const writeRes = writeLocalFile(fileSpec, session.cwd);
          recordAudit({ type: "write_file_result", ...writeRes });
        }
      }

      // 9. Optional standalone local command executions (e.g. zy-mail CLI)
      if (Array.isArray(turnCfg.execCommands) && !signal.aborted) {
        for (const cmdSpec of turnCfg.execCommands) {
          if (signal.aborted) break;
          const cmdRes = await execLocalCommand(cmdSpec, session.cwd);
          recordAudit({ type: "exec_result", exec: cmdSpec, result: cmdRes });
        }
      }

      // 10. Streaming agent_message_chunk frames
      let chunks = [];
      if (Array.isArray(turnCfg.chunks)) {
        chunks = turnCfg.chunks.map((c) => String(c));
      } else if (typeof turnCfg.text === "string") {
        chunks = splitByCodePoints(turnCfg.text, turnCfg.chunkCodePoints || 0);
      } else if (turnCfg.echoPrompt) {
        chunks = [`Echo: ${promptText}`];
      }

      for (const chunk of chunks) {
        if (signal.aborted) break;
        sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: chunk },
          },
        });
        if (turnCfg.chunkDelayMs > 0) {
          await sleepAbortable(turnCfg.chunkDelayMs, signal);
        }
      }

      // 10b. Optional standard usage_update notification
      if (turnCfg.usageUpdate && typeof turnCfg.usageUpdate === "object" && !signal.aborted) {
        sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "usage_update",
            ...turnCfg.usageUpdate,
          },
        });
      }

      // 11. Optional cancellable delay before turn completion
      if (turnCfg.delayBeforeEndMs > 0 && !signal.aborted) {
        await sleepAbortable(turnCfg.delayBeforeEndMs, signal);
      }

      // 12. Hang simulation (ignores session/cancel and stays alive even if stdin closes)
      if (hang) {
        recordAudit({ type: "hang_entered", sessionId });
        const keepAlive = setInterval(() => {}, 60_000);
        await new Promise(() => {
          void keepAlive;
        });
      }

      if (signal.aborted) {
        recordAudit({ type: "prompt_cancelled", sessionId });
        sendResult(id, { stopReason: "cancelled" });
        return;
      }

      const result = {
        stopReason: turnCfg.stopReason || "end_turn",
        ...(turnCfg.usage ? { usage: turnCfg.usage } : {}),
      };
      sendResult(id, result);
    } finally {
      if (session.activePrompt?.abortController === abortController) {
        session.activePrompt = null;
      }
    }
  }

  function handleSessionCancel(params) {
    const sessionId = params?.sessionId;
    const session = sessions.get(sessionId);
    const ignoredDueToHang = Boolean(session?.activePrompt?.hang);
    recordAudit({
      type: "session/cancel",
      sessionId,
      hasActivePrompt: Boolean(session?.activePrompt),
      ignoredDueToHang,
    });
    if (session?.activePrompt && !ignoredDueToHang) {
      session.activePrompt.abortController.abort();
    }
  }

  function handleIncomingMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    // Response from client to an agent-initiated JSON-RPC request
    if (hasId(msg) && typeof msg.method !== "string") {
      const pending = pendingClientRequests.get(msg.id);
      if (pending) {
        pending.resolve({
          aborted: false,
          result: Object.prototype.hasOwnProperty.call(msg, "result") ? msg.result : null,
          error: Object.prototype.hasOwnProperty.call(msg, "error") ? msg.error : null,
        });
      } else {
        recordAudit({ type: "unmatched_client_response", msg });
      }
      return;
    }

    const method = msg.method;
    const params = msg.params;
    const isRequest = hasId(msg);

    if (!isRequest) {
      if (method === "session/cancel") {
        handleSessionCancel(params);
      } else {
        recordAudit({ type: "notification_received", method, params });
      }
      return;
    }

    const id = msg.id;
    const dispatch = async () => {
      switch (method) {
        case "initialize":
          await handleInitialize(id, params);
          break;
        case "session/new":
          await handleSessionNew(id, params);
          break;
        case "session/load":
          await handleSessionLoad(id, params);
          break;
        case "session/resume":
          await handleSessionResume(id, params);
          break;
        case "session/prompt":
          await handleSessionPrompt(id, params);
          break;
        default:
          recordAudit({ type: "unknown_method", id, method, params });
          sendError(id, -32601, `Method not found: ${String(method)}`);
      }
    };

    dispatch().catch((err) => {
      recordAudit({ type: "internal_error", id, method, error: err?.message || String(err) });
      sendError(id, -32603, err?.message || "Internal error");
    });
  }

  const decoder = new StringDecoder("utf8");
  let lineBuffer = "";

  function flushLines(final = false) {
    let newlineIndex;
    while ((newlineIndex = lineBuffer.indexOf("\n")) !== -1) {
      const line = lineBuffer.slice(0, newlineIndex).trim();
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      if (!line) continue;
      try {
        handleIncomingMessage(JSON.parse(line));
      } catch (err) {
        recordAudit({ type: "parse_error", line, error: err.message });
        sendError(null, -32700, `Parse error: ${err.message}`);
      }
    }
    if (final) {
      const tail = lineBuffer.trim();
      lineBuffer = "";
      if (tail) {
        try {
          handleIncomingMessage(JSON.parse(tail));
        } catch (err) {
          recordAudit({ type: "parse_error", line: tail, error: err.message });
          sendError(null, -32700, `Parse error: ${err.message}`);
        }
      }
    }
  }

  process.stdin.on("data", (chunk) => {
    lineBuffer += decoder.write(chunk);
    flushLines(false);
  });

  process.stdin.on("end", () => {
    lineBuffer += decoder.end();
    flushLines(true);
    recordAudit({ type: "stdin_end" });
  });

  process.stdin.resume();
}

const isDirectExecution = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
})();

if (isDirectExecution) {
  startMockAcpAgent();
}
