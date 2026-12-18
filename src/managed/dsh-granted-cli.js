import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createAgentResult, writeAgentResult } from "../cli/agent-result.js";
import { checkGrantReference, grantRequired, managedDshCall, searchQuery } from "./dsh-transport.js";
import { managedError } from "./lease.js";
import { exactObject } from "./protocol.js";

const ENTRY = fileURLToPath(import.meta.url);
const MAX_REPLY_BYTES = 32 * 1024;
const CHILD_ENV = ["SystemRoot", "WINDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL"];
const MESSAGES = {
  INPUT_INVALID: "Use Coremail status or search with a valid query",
  MANAGED_GRANT_REQUIRED: "The Coremail Host grant is no longer available",
  MANAGED_LOGIN_REQUIRED: "Coremail requires an authenticated mailbox session",
  MANAGED_RPC_UNAVAILABLE: "The Coremail managed service did not return a usable response",
};

function checkCliCommand(command) {
  if (command?.action === "status" && exactObject(command, ["action"])) return command;
  if (command?.action === "search" && exactObject(command, ["action", "query"])) {
    return { action: "search", query: searchQuery(command.query) };
  }
  throw managedError("INPUT_INVALID", MESSAGES.INPUT_INVALID);
}

function failure(code) {
  const stable = Object.hasOwn(MESSAGES, code) ? code : "MANAGED_RPC_UNAVAILABLE";
  return managedError(stable, MESSAGES[stable]);
}

/** The DSH Host calls this after admission. The inherited channel carries the one request. */
export async function invokeGrantedCli(node, reference, input, signal) {
  const command = checkCliCommand(input);
  if (signal?.aborted) throw grantRequired();
  const bounded = AbortSignal.timeout(6500);
  const active = signal ? AbortSignal.any([signal, bounded]) : bounded;
  const env = Object.fromEntries(CHILD_ENV.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  return new Promise((resolve, reject) => {
    const child = fork(ENTRY, [], { execPath: node, execArgv: [], stdio: ["ignore", "pipe", "ignore", "ipc"], env, windowsHide: true });
    const cancel = () => { child.kill("SIGKILL"); };
    active.addEventListener("abort", cancel, { once: true });
    if (active.aborted) cancel();
    const chunks = [];
    let bytes = 0;
    let unusable = false;
    child.stdout.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > MAX_REPLY_BYTES) { unusable = true; cancel(); }
      else chunks.push(chunk);
    });
    child.on("error", () => { unusable = true; cancel(); });
    child.send({ reference, command }, error => { if (error) { unusable = true; cancel(); } });
    child.once("close", exit => {
      active.removeEventListener("abort", cancel);
      try {
        if (signal?.aborted) throw grantRequired();
        if (bounded.aborted || unusable) throw failure();
        const result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        if (result?.schema_version !== 1 || result.command !== `coremail ${command.action}`
          || result.cli_version !== reference.install.version) throw failure();
        if (exit !== 0 || result.status !== "ready" || result.code !== "OK") throw failure(result.code);
        resolve(result);
      } catch (error) {
        reject(failure(error?.code));
      }
    });
  });
}

async function main() {
  let command = "coremail";
  try {
    // A path, a mount ID and caller-supplied environment are public inputs.
    if (!process.connected || process.argv.length !== 2) throw grantRequired();
    const [request] = await once(process, "message", { signal: AbortSignal.timeout(2500) });
    if (!exactObject(request, ["reference", "command"])) throw grantRequired();
    const reference = checkGrantReference(request.reference);
    const { action, query } = checkCliCommand(request.command);
    command += ` ${action}`;
    const data = await managedDshCall(reference, action, { query });
    writeAgentResult(createAgentResult({ command, data, sideEffects: { local_read: true } }));
  } catch (error) {
    const { code, message } = failure(error?.code);
    const retryable = code === "MANAGED_RPC_UNAVAILABLE";
    writeAgentResult(createAgentResult({ command, status: retryable ? "failed" : "blocked", code, message, retryable }),
      { exitCode: retryable ? 1 : 2 });
  } finally {
    if (process.connected) process.disconnect();
  }
}

if (process.argv[1] === ENTRY) await main();
