#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { createAgentResult, writeAgentResult } from "../src/cli/agent-result.js";
import { managedError } from "../src/managed/lease.js";
import {
  ACTIONS, PROTOCOL, SHARED_ACTIONS, SHARED_PROTOCOL, readStdinJson, validateRequest, validateSharedRequest,
} from "../src/managed/protocol.js";

const RETRYABLE = new Set([
  "MANAGED_CAPACITY", "MANAGED_CANCELED", "MANAGED_TIMEOUT", "MANAGED_BUSY", "MANAGED_PROBE_UNREACHABLE",
  "MANAGED_START_PENDING", "MANAGED_STOP_PENDING", "MANAGED_STOP_UNCONFIRMED", "MANAGED_MAINTENANCE",
]);

function publicFailure(error, signal) {
  if (signal.aborted && signal.reason?.code === "MANAGED_CANCELED") return signal.reason;
  if (error?.name === "TimeoutError" || error?.cause?.name === "TimeoutError") {
    return managedError("MANAGED_TIMEOUT", "The Coremail request exceeded its deadline");
  }
  if (error?.errcode === 5 && error?.code === "ERR_SQLITE_ERROR") {
    return managedError("MANAGED_BUSY", "Coremail state is temporarily busy");
  }
  if (error?.code === "INPUT_INVALID" || /^MANAGED_[A-Z_]+$/u.test(error?.code ?? "")) return error;
  return managedError("MANAGED_INTERNAL", "Coremail could not complete the managed action");
}

async function loadRelease(...input) {
  const { loadManagedRelease } = await import("../src/managed/release.js");
  return loadManagedRelease(...input);
}

export async function runManagedCli(argv, { stdin = process.stdin, env = process.env, signal = new AbortController().signal } = {}) {
  const [verb, ...flags] = argv;
  const candidate = SHARED_ACTIONS.find(action => action.replaceAll("_", "-") === verb);
  let action = ACTIONS.includes(candidate) ? candidate : null;
  let command = action ? `managed ${action}` : "managed";
  const effects = {};
  const data = { protocol: PROTOCOL, action };
  try {
    if (!SHARED_ACTIONS.includes(candidate) || flags.length !== 2 || new Set(flags).size !== 2
      || !flags.includes("--stdin-json") || !flags.includes("--agent-json")) {
      throw managedError("INPUT_INVALID", "Choose one Coremail managed action with --stdin-json and --agent-json");
    }
    const inputSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const input = await readStdinJson(stdin, inputSignal);
    if (input?.protocol === SHARED_PROTOCOL) {
      action = candidate;
      command = `managed ${verb}`;
      data.action = action;
      data.protocol = SHARED_PROTOCOL;
      const request = validateSharedRequest(action, input);
      const { runSharedManaged } = await import("../src/managed/shared-controller.js");
      const result = await runSharedManaged(action, request, { env, signal, effects, loadRelease });
      return { exitCode: 0, result: createAgentResult({ command, data: result, sideEffects: effects }) };
    }
    if (!action) throw managedError("INPUT_INVALID", "Choose one Coremail managed action with --stdin-json and --agent-json");
    const request = validateRequest(action, input);
    const { runManaged } = await import("../src/managed/controller.js");
    const result = await runManaged(action, request, { env, signal, effects, loadRelease });
    return { exitCode: 0, result: createAgentResult({ command, data: result, sideEffects: effects }) };
  } catch (error) {
    const failure = publicFailure(error, signal);
    const retryable = RETRYABLE.has(failure.code);
    const nextAction = retryable && action === "upgrade" ? { code: "MANAGED_RECONCILE_UPGRADE" }
      : (retryable && ["activate", "begin_setup", "deactivate"].includes(action)
        ? { code: "MANAGED_RECONCILE_REQUEST" } : null);
    return { exitCode: retryable ? 1 : 2, result: createAgentResult({
      command, status: retryable ? "failed" : "blocked", code: failure.code, message: failure.message,
      retryable, data, sideEffects: effects, nextAction,
    }) };
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const abort = new AbortController();
  const cancel = () => abort.abort(managedError("MANAGED_CANCELED", "The Coremail request was canceled"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const output = await runManagedCli(process.argv.slice(2), { signal: abort.signal });
  writeAgentResult(output.result, { exitCode: output.exitCode });
}
