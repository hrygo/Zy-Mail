/**
 * CLI router: maps the top-level command to its domain module. All output
 * goes through the presenter; the headless container is accepted so commands
 * can consume non-approval ports without ever reaching the UI composition root.
 */
import { agentJson, cmd, rawArgv } from "./context.js";
import { commandNames, getCommand } from "./command-catalog.js";
import { createAgentResult, errorAgentResult, writeAgentResult } from "./presenter.js";
import { enforceAgentCallerGuard } from "./agent-caller-guard.js";
import { runCatalogCommand } from "./commands/catalog.js";
import { runAuthCommand, AUTH_COMMANDS } from "./commands/auth.js";
import { runDoctorCommand } from "./commands/doctor.js";
import { runSystemCommand } from "./commands/system.js";
import { runPipelineCommand, PIPELINE_COMMANDS } from "./commands/pipeline.js";
import { runMailCommand, MAIL_COMMANDS } from "./commands/mail.js";
import { runDraftCommand, DRAFT_COMMANDS } from "./commands/draft.js";
import { runActionCommand, ACTION_COMMANDS } from "./commands/action.js";
import { runKnowledgeCommand, KNOWLEDGE_COMMANDS } from "./commands/knowledge.js";

const DOMAIN_BY_COMMAND = new Map();
for (const [domain, names] of [
  ["pipeline", PIPELINE_COMMANDS],
  ["auth", AUTH_COMMANDS],
  ["doctor", ["doctor", "onboard", "configure", "policy"]],
  ["system", ["help", "--help", "-h", "schema", "version", "--version", "-V", "setup", "webui", "install", "update"]],
  ["mail", MAIL_COMMANDS],
  ["draft", DRAFT_COMMANDS],
  ["action", ACTION_COMMANDS],
  ["knowledge", KNOWLEDGE_COMMANDS],
]) {
  for (const name of names) DOMAIN_BY_COMMAND.set(name, domain);
}

export function domainForCommand(name) {
  const mapped = DOMAIN_BY_COMMAND.get(name);
  if (mapped) return mapped;
  return getCommand(name) ? "catalog" : "unknown";
}

/**
 * Dispatch one CLI invocation. `container` is the headless composition root
 * built by bin/zy-mail.js (non-approval ports only).
 */
export async function dispatchCliCommand({ container } = {}) {
  const callerGuard = enforceAgentCallerGuard({ rawArgv, cmd, agentJson });
  if (callerGuard.blocked) return null;

  if (["doctor", "query"].includes(cmd) && rawArgv.filter((value) => value === "--agent-json").length > 1) {
    writeAgentResult(createAgentResult({
      command: cmd, status: "failed", code: cmd === "doctor" ? "INPUT_INVALID" : "INVALID_ARGUMENT",
      message: "--agent-json was provided more than once", data: { path: "--agent-json" },
    }), { exitCode: 1 });
    return null;
  }
  switch (domainForCommand(cmd)) {
    case "pipeline": return runPipelineCommand({ container });
    case "auth": return runAuthCommand({ container });
    case "doctor": return runDoctorCommand({ container });
    case "system": return runSystemCommand({ container });
    case "mail": return runMailCommand({ container });
    case "draft": return runDraftCommand({ container });
    case "action": return runActionCommand({ container });
    case "knowledge": return runKnowledgeCommand({ container });
    case "catalog": return runCatalogCommand({ container });
    default: {
      if (agentJson) {
        const result = errorAgentResult({ command: cmd, error: new Error(`Unknown command: ${cmd}`), data: { available: commandNames() } });
        writeAgentResult(result, { exitCode: 1 });
        return null;
      }
      console.error("Unknown command: " + cmd);
      console.error("Run 'zy-mail help' for available commands.");
      process.exit(1);
    }
  }
}
