#!/usr/bin/env node
import {
  createAgentResult,
  errorAgentResult,
  writeAgentResult,
} from "../../src/cli/agent-result.js";
import { readConfiguredIdentity } from "../../src/cli/identity.js";

const AGENT_JSON = process.argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const args = process.argv.slice(2).filter((value) => value !== "--agent-json");

function emit(result, exitCode) {
  if (AGENT_JSON) return writeAgentResult(result, { exitCode });
  process.stdout.write(`${JSON.stringify(result.data ?? result, null, 2)}\n`);
  process.exitCode = exitCode;
  return result;
}

if (args.length > 0) {
  const error = Object.assign(new Error("identity does not accept arguments"), { code: "IDENTITY_ARGUMENT_INVALID" });
  emit(errorAgentResult({
    command: "identity",
    error,
    sideEffects: { localRead: false, localWrite: false, remoteRead: false, remoteWrite: false },
  }), 1);
} else {
  const identity = readConfiguredIdentity();
  emit(createAgentResult({
    command: "identity",
    code: "IDENTITY_READY",
    message: identity.configured ? "Sender identity is configured" : "Sender identity needs configuration",
    data: identity,
    sideEffects: { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false },
    retryable: false,
    nextAction: identity.configured ? null : { code: "CONFIGURE_IDENTITY", command: "zy-mail onboard --if-needed" },
  }), 0);
}
