#!/usr/bin/env node
import { createKnowledgeRuntime } from "../../src/knowledge/runtime.js";
import { readHindsightProjectionStatus } from "../../src/integrations/hindsight/status.js";
import { isKnowledgeId } from "../../src/knowledge/ids.js";
import { issueChatMaintenanceGrant } from "../../src/knowledge/maintenance-grants.js";
/**
 * `zy-mail knowledge search|read|write|write-confirmed|operation` -- the CLI
 * entry points for knowledge services and chat-authorized single writes.
 *
 * There is one implementation of each tool and this is not it. Parsing, safe
 * input loading and the process envelope live here; the request rules, the
 * result schemas and the services live in `src/knowledge/`, shared with HTTP.
 *
 * Two things this entry owes the product beyond running the tools:
 *
 * - It requires the current V2 schema before building any service.
 * - `operation` reads the ledger and stops there. Looking up a receipt must
 *   never be the thing that repairs a database.
 */
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TextDecoder } from "node:util";

import { createAgentResult, errorAgentResult, safeErrorMessage, writeAgentResult } from "../../src/cli/agent-result.js";
import { config } from "../../src/config.js";
import { closeDb, getDb } from "../../src/db/index.js";
import { MIGRATION_INSPECTION_ACTION, safeMigrationDiagnostic } from "../../src/db/migrations/diagnostics.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { SCHEMA_EPOCH_V2 } from "../../src/db/schema-v2.js";
import { assertKnowledgeInput, assertKnowledgeOutput, knowledgeWriteBatchSummary } from "../../src/knowledge/contracts.js";
import { KnowledgeError } from "../../src/knowledge/errors.js";
import { createOperationService } from "../../src/knowledge/operations.js";
import { createLocalCliPrincipal } from "../../src/knowledge/policy.js";
import { createReadService } from "../../src/knowledge/read.js";
import { createResourceService } from "../../src/knowledge/resources.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createKnowledgeWriter } from "../../src/knowledge/source-capture.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { paths } from "../../src/paths.js";
import { assertAgentWorkspacePath } from "../../src/services/agent-workspace-path.js";
import { isIdempotencyKey } from "../../src/workspace/ids.js";
import { createObjectStore } from "../../src/workspace/object-store.js";

const COMMAND = "knowledge";
const MAX_INPUT_BYTES = 1024 * 1024;
const INPUT_COMMANDS = new Set(["search", "read", "write", "write-confirmed"]);
const KNOWLEDGE_WRITE_ACTIONS = new Set(["create", "revise", "archive", "restore", "verify", "merge"]);
const TOOL_FOR_COMMAND = Object.freeze({
  search: "knowledge_search",
  read: "knowledge_read",
  write: "knowledge_write",
  "write-confirmed": "knowledge_write",
  operation: "knowledge_operation",
  projection: "knowledge_projection",
});

const AGENT_JSON = process.argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const args = process.argv.slice(2).filter((value) => value !== "--agent-json");

/**
 * `KnowledgeError` takes its text from the catalogue and discards whatever a
 * call site passes, so this takes only a code. Writing a helpful sentence here
 * would read as if it reached the caller, and it does not.
 */
function argumentError(code) {
  return new KnowledgeError(code, { details: {} });
}

function sideEffectsFor(command) {
  return {
    localRead: true,
    localWrite: command === "write" || command === "write-confirmed",
    remoteRead: false,
    remoteWrite: false,
  };
}

function emit(result, exitCode) {
  if (AGENT_JSON || result.status === "needs_user_action") {
    writeAgentResult(result, { exitCode });
    return result;
  }
  process.stdout.write(`${JSON.stringify(result.data ?? result, null, 2)}\n`);
  process.exitCode = exitCode;
  return result;
}

function fail(error, command, effects = sideEffectsFor(command)) {
  const isKnowledge = error instanceof KnowledgeError;
  const migration = safeMigrationDiagnostic(error);
  if (process.env.ZYMAIL_DEBUG === "1") {
    try {
      const rawMsg = error?.stack || error?.message || String(error);
      process.stderr.write(`[zy-mail knowledge] ${safeErrorMessage(rawMsg)}\n`);
    } catch {
      // Diagnostic stderr reporting must fail open
    }
  }
  const result = errorAgentResult({
    command: COMMAND,
    error: migration ?? error,
    status: migration ? "needs_user_action" : "failed",
    nextAction: migration ? MIGRATION_INSPECTION_ACTION
      : isKnowledge && error.nextAction ? { code: error.nextAction } : null,
    sideEffects: migration ? { ...effects, localWrite: false } : effects,
  });
  if (migration) return emit(result, 10);
  return emit(result, isKnowledge ? exitCodeFor(error) : 1);
}

function exitCodeFor(error) {
  const status = error?.httpStatus ?? 500;
  if (status >= 400 && status < 500) return 2;
  return 1;
}

function parseOptions(values, allowed) {
  const options = {};
  for (let index = 0; index < values.length; index += 2) {
    const flag = values[index];
    const key = flag.slice(2);
    const value = values[index + 1];
    if (!allowed.includes(flag) || value === undefined || value.startsWith("--") || Object.hasOwn(options, key)) {
      throw argumentError("INVALID_ARGUMENT");
    }
    options[key] = value;
  }
  return options;
}

function parseInvocation() {
  const subcommand = args[0];
  if (!subcommand || !Object.hasOwn(TOOL_FOR_COMMAND, subcommand)) {
    throw argumentError("INVALID_ARGUMENT");
  }
  const allowed = INPUT_COMMANDS.has(subcommand) ? ["--input"]
    : subcommand === "projection" ? ["--entry"] : ["--id", "--scope", "--action", "--request-id"];
  const options = parseOptions(args.slice(1), allowed);
  if (INPUT_COMMANDS.has(subcommand)) {
    if (!options.input?.trim() || options.input === "-") throw argumentError("INVALID_ARGUMENT");
    return { subcommand, inputPath: options.input };
  }
  if (subcommand === "projection") {
    if (!isKnowledgeId(options.entry)) throw argumentError("INVALID_ARGUMENT");
    return { subcommand, entryId: options.entry };
  }
  const { id, scope, action, "request-id": requestId } = options;
  if (id !== undefined) {
    if (!id.trim() || Object.keys(options).length !== 1) throw argumentError("INVALID_ARGUMENT");
    return { subcommand, operationId: id };
  }
  if (!scope?.trim() || scope.length > 128 || !KNOWLEDGE_WRITE_ACTIONS.has(action) || !isIdempotencyKey(requestId)) {
    throw argumentError("INVALID_ARGUMENT");
  }
  return { subcommand, operationSelector: { scopeId: scope, action, requestId } };
}

/**
 * Reading someone else's file is the only filesystem work this command does,
 * and it is done the same way the old direct-analysis adapter did it: no
 * symlink, no oversized payload, no silent replacement of invalid bytes.
 */
function parseInputFile(inputPath) {
  const guard = assertAgentWorkspacePath(inputPath, {
    kind: "input",
    onError: () => argumentError("INVALID_ARGUMENT"),
  });
  const effectivePath = guard?.canonicalPath || inputPath;
  let stat;
  try {
    stat = lstatSync(effectivePath);
  } catch {
    throw argumentError("INVALID_ARGUMENT");
  }
  if (stat.isSymbolicLink()) throw argumentError("INVALID_ARGUMENT");
  if (!stat.isFile()) throw argumentError("INVALID_ARGUMENT");
  if (stat.size > MAX_INPUT_BYTES) throw argumentError("PAYLOAD_TOO_LARGE");

  let bytes;
  try {
    bytes = readFileSync(effectivePath);
  } catch {
    throw argumentError("INVALID_ARGUMENT");
  }
  if (bytes.byteLength > MAX_INPUT_BYTES) throw argumentError("PAYLOAD_TOO_LARGE");

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw argumentError("INVALID_ARGUMENT");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw argumentError("INVALID_ARGUMENT");
  }
}

/**
 * The services the route builds, built the same way.
 *
 * Search and read get no cursor signing key, exactly as the route leaves it:
 * a caller cannot page or continue a truncated document here either, and
 * inventing an unsigned cursor would be forgeable. The CLI and HTTP answering
 * differently on that point would be worse than both of them refusing.
 */
function buildServices(db, { allowKeyCreation = false } = {}) {
  const objectStore = createObjectStore();
  const resources = createResourceService({
    db,
    objects: objectStore,
    root: resolve(paths.workspace, "files"),
  });
  const runtime = createKnowledgeRuntime({ db, resources, accountNamespace: config.credentials.account,
    allowKeyCreation });
  return { signer: runtime.signer, searchService: runtime.search, readService: runtime.read,
    writeService: runtime.writer, operationService: runtime.operations };
}

async function execute({ subcommand, input, operationId, operationSelector, entryId }) {
  const tool = TOOL_FOR_COMMAND[subcommand];
  const readOnly = subcommand !== "write" && subcommand !== "write-confirmed";
  let db;
  try {
    db = readOnly ? openReadOnlyDb() : getDb(undefined, { requireCurrentSchema: true });
  } catch (error) {
    if (error?.schemaEpoch !== undefined && error.schemaEpoch !== SCHEMA_EPOCH_V2 &&
        (!readOnly || error.code === "DB_SCHEMA_NOT_READY")) {
      throw new KnowledgeError("MIGRATION_REQUIRED");
    }
    throw error;
  }
  try {
    const services = buildServices(db, { allowKeyCreation: !readOnly });
    const principal = createLocalCliPrincipal();
    let result;
    if (subcommand === "projection") {
      result = readHindsightProjectionStatus({db,config:config.hindsight,accountNamespace:config.credentials.account,entryId});
    } else if (subcommand === "operation") {
      result = operationSelector
        ? services.operationService.knowledgeWriteResultByRequest({ principal, ...operationSelector })
        : services.operationService.operationResult(operationId);
    } else {
      if (subcommand === "search") result = services.searchService.search({ principal, ...input });
      else if (subcommand === "read") result = services.readService.read({ principal, ...input });
      else if (subcommand === "write-confirmed") {
        const chatGrantRef=issueChatMaintenanceGrant({principal,command:input.commands[0],signer:services.signer,
          expiresAt:new Date(Date.now()+10*60000).toISOString()});
        result = await services.writeService.execute({ principal, ...input }, { chatGrantRef });
      } else result = await services.writeService.execute({ principal, ...input });
    }
    if (subcommand !== "projection") assertKnowledgeOutput(tool, result);

    // `data` is the tool's answer and nothing else. `write-result` is closed to
    // three fields, so the batch reading cannot be smuggled in beside the
    // results a caller has to be able to trust; it goes in the envelope, which
    // is where this CLI's own opinion belongs.
    const batch = !readOnly ? knowledgeWriteBatchSummary(result) : null;
    const pending = Boolean(batch?.pending);
    const needsAction = Boolean(batch?.needs_action);
    const exitCode = pending || needsAction ? 10 : batch?.overall_error ? 2 : 0;
    const code = !batch ? "KNOWLEDGE_READY"
      : needsAction ? "KNOWLEDGE_WRITE_NEEDS_ACTION"
        : pending ? "KNOWLEDGE_WRITE_PENDING"
          : batch.overall_error ? "KNOWLEDGE_WRITE_FAILED"
            : batch.partial ? "KNOWLEDGE_WRITE_PARTIAL"
              : "KNOWLEDGE_WRITE_READY";
    let nextAction = null;
    let message;
    if (needsAction) {
      const unresolved = result.results.filter(({ outcome }) => outcome === "needs_action");
      nextAction = { code: "reconcile_effect", args: { operation_ids: unresolved.map(item => item.operation_id) } };
      message = `${batch.needs_action} of ${batch.total} command(s) need reconciliation`;
    } else if (pending) {
      const waiting = result.results.filter(({ outcome }) => outcome === "pending");
      nextAction = { code: "retry_same_request", args: {
        operation_ids: waiting.map(item => item.operation_id),
        retry_after_ms: Math.max(...waiting.map(item => item.error.details.retry_after_ms ?? 0)),
      } };
      message = `${batch.pending} of ${batch.total} command(s) are pending`;
    } else if (batch?.overall_error) {
      nextAction = { code: "INSPECT_FAILED_COMMANDS" };
      message = `${batch.failed} of ${batch.total} command(s) failed`;
    } else if (batch?.partial) {
      message = `${batch.succeeded} of ${batch.total} commands succeeded`;
    }
    const receipt = createAgentResult({
      command: COMMAND,
      status: pending || needsAction ? "blocked" : "ready",
      code,
      message,
      data: result,
      sideEffects: result.side_effects ?? sideEffectsFor(subcommand),
      retryable: pending && !needsAction,
      nextAction,
    });
    return emit(receipt, exitCode);
  } finally {
    if (readOnly) db.close();
    else closeDb();
  }
}

async function run() {
  let invocation;
  try {
    invocation = parseInvocation();
  } catch (error) {
    return fail(error, "search", { localRead: false, localWrite: false });
  }
  if (INPUT_COMMANDS.has(invocation.subcommand)) {
    try {
      invocation.input = assertKnowledgeInput(TOOL_FOR_COMMAND[invocation.subcommand], parseInputFile(invocation.inputPath));
      if (invocation.subcommand === "write-confirmed") {
        const command=invocation.input.commands?.[0];
        if (invocation.input.commands?.length!==1 || invocation.input.authorization_ref!==undefined
          || command?.capture_context?.mode!=="explicit_agent"
          || Object.keys(command.capture_context).some(key=>key!=="mode"))
          throw argumentError("INVALID_ARGUMENT");
      }
    } catch (error) {
      return fail(error, invocation.subcommand, { localRead: true, localWrite: false });
    }
  }
  try {
    return await execute(invocation);
  } catch (error) {
    return fail(error, invocation.subcommand);
  }
}

run().catch((error) => {
  fail(error, "search");
});
