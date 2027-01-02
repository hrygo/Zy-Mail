/**
 * Secondary CLI caller guard enforced in `src/adapters/cli/router.js` before
 * dispatching any command when invoked by Zy-Mail's Agent Handoff runtime.
 *
 * - Blocks all L3 commands (and unparseable / unknown commands / disallowed flags).
 * - Blocks all L2 commands when `ZYMAIL_AGENT_TRANSPORT=headless`.
 * - Emits a compliant `command-result-v1` envelope when `--agent-json` is set.
 */
import {
  AGENT_TRANSPORT_ACP,
  AGENT_TRANSPORT_HEADLESS,
  CLI_POLICY_LEVELS,
  classifyZyMailArgv,
  isAgentHandoffCaller,
  isHeadlessAgentTransport,
} from "../../domain/agent-handoff/cli-command-policy.js";
import { createAgentResult, writeAgentResult } from "./presenter.js";

export function evaluateAgentCallerGuard({ rawArgv = [], env = process.env } = {}) {
  if (!isAgentHandoffCaller(env)) {
    return {
      allowed: true,
      enforced: false,
      transport: null,
      code: null,
      message: null,
      nextAction: null,
      classification: null,
    };
  }

  const headless = isHeadlessAgentTransport(env);
  const transport = headless ? AGENT_TRANSPORT_HEADLESS : AGENT_TRANSPORT_ACP;
  const classification = classifyZyMailArgv(rawArgv);

  if (classification.level === CLI_POLICY_LEVELS.L1) {
    return {
      allowed: true,
      enforced: true,
      transport,
      code: null,
      message: null,
      nextAction: null,
      classification,
    };
  }

  if (classification.level === CLI_POLICY_LEVELS.L2) {
    if (!headless) {
      return {
        allowed: true,
        enforced: true,
        transport,
        code: null,
        message: null,
        nextAction: null,
        classification,
      };
    }

    const label = classification.scopeKey || classification.command || "command";
    return {
      allowed: false,
      enforced: true,
      transport,
      code: "HEADLESS_READONLY_VIOLATION",
      message: `Local write command (${label}) is blocked in headless read-only agent mode`,
      nextAction: null,
      classification,
    };
  }

  // L3 hard block (including unknown command, unknown subcommand, disallowed flags)
  const label = classification.scopeKey || classification.command || "command";
  const isSend = classification.reason === "blocked_l3_send";
  const message = isSend
    ? classification.hint
    : `Command (${label}) is blocked by Zy-Mail agent handoff CLI policy (${classification.reason})`;
  const nextAction = isSend
    ? { code: "USE_DRAFT_PREPARE", command: "zy-mail draft prepare --help --agent-json" }
    : null;

  return {
    allowed: false,
    enforced: true,
    transport,
    code: "AGENT_CLI_POLICY_BLOCKED",
    message,
    nextAction,
    classification,
  };
}

export function enforceAgentCallerGuard({
  rawArgv = [],
  cmd = "help",
  agentJson = false,
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  exit = (code) => { process.exitCode = code; },
} = {}) {
  const decision = evaluateAgentCallerGuard({ rawArgv, env });
  if (decision.allowed) {
    return { blocked: false, decision, result: null };
  }

  if (agentJson) {
    const commandLabel = decision.classification?.command || cmd || "zy-mail";
    const result = createAgentResult({
      command: commandLabel,
      status: "blocked",
      code: decision.code,
      message: decision.message,
      retryable: false,
      sideEffects: {},
      data: {
        level: decision.classification?.level || CLI_POLICY_LEVELS.L3,
        scope_key: decision.classification?.scopeKey ?? null,
        reason: decision.classification?.reason || "blocked",
        matched_flag: decision.classification?.matchedFlag ?? null,
        transport: decision.transport,
      },
      nextAction: decision.nextAction,
    });
    writeAgentResult(result, { stdout, exitCode: null });
    exit(1);
    return { blocked: true, decision, result };
  }

  stderr.write(`[zy-mail] ${decision.code}: ${decision.message}\n`);
  exit(1);
  return { blocked: true, decision, result: null };
}
