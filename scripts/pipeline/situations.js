#!/usr/bin/env node
/**
 * Local Situation commands for the public `zy-mail situation` CLI.
 *
 * This adapter owns command parsing, safe JSON input loading, and the
 * command-result-v1 envelope. All domain behavior remains in the workspace
 * Situation service; this script never creates an ApiSession or contacts
 * Coremail.
 */
import { lstatSync, readFileSync } from "node:fs";
import { TextDecoder } from "node:util";

import {
  createAgentResult,
  errorAgentResult,
  writeAgentResult,
} from "../../src/cli/agent-result.js";
import { closeDb, getDb, initSchema } from "../../src/db/index.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { createAuditService } from "../../src/workspace/audit.js";
import { hashCanonical } from "../../src/workspace/canonical.js";
import { createOperationIdempotencyAdapter } from "../../src/workspace/operation-idempotency.js";
import { isPublicId } from "../../src/workspace/ids.js";
import { createSituationService } from "../../src/workspace/situations.js";
import { assertAgentWorkspacePath } from "../../src/services/agent-workspace-path.js";
import { readActionItem, updateActionItem } from "../../src/services/action-item-service.js";

const MAX_INPUT_BYTES = 1024 * 1024;
const STATUSES = new Set(["active", "waiting", "snoozed", "completed", "ignored"]);
const PRIORITIES = new Set(["P0", "P1", "P2"]);
const COMMANDS = new Set(["list", "show", "create", "update", "attach-email", "attach-thread", "attach-action", "detach-action"]);
const AGENT_JSON = process.argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const args = process.argv.slice(2).filter((value) => value !== "--agent-json");

class SituationCliError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SituationCliError";
    this.code = code;
  }
}

function sideEffects({ localRead = false, localWrite = false } = {}) {
  return {
    localRead,
    localWrite,
    remoteRead: false,
    remoteWrite: false,
    externalNotification: false,
    destructiveRemote: false,
  };
}

function emit(result, exitCode, { forceAgent = false } = {}) {
  if (AGENT_JSON || forceAgent) {
    writeAgentResult(result, { exitCode });
    return result;
  }
  process.stdout.write(`${JSON.stringify(result.data ?? result, null, 2)}\n`);
  process.exitCode = exitCode;
  return result;
}

function fail(error, effects = {}) {
  return emit(errorAgentResult({
    command: "situation",
    error,
    sideEffects: sideEffects(effects),
  }), 1, { forceAgent: true });
}

function argumentError(code, message) {
  return new SituationCliError(code, message);
}

function requireValue(values, index, option) {
  const value = values[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw argumentError("SITUATION_ARGUMENT_INVALID", `${option} requires a value`);
  }
  return value;
}

function parseOptions(values, allowedOptions) {
  const options = {};
  const positional = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    if (!allowedOptions.has(value)) throw argumentError("SITUATION_ARGUMENT_INVALID", "unknown Situation option");
    if (Object.hasOwn(options, value)) throw argumentError("SITUATION_ARGUMENT_INVALID", "duplicate Situation option");
    options[value] = requireValue(values, index, value);
    index += 1;
  }
  return { options, positional };
}

function requireSituationId(value) {
  if (typeof value !== "string" || !isPublicId(value, "sit")) {
    throw argumentError("SITUATION_ID_INVALID", "Situation ID is invalid");
  }
  return value;
}

function requireStatus(value) {
  if (!STATUSES.has(value)) throw argumentError("STATUS_INVALID", "Situation status is invalid");
  return value;
}

function requirePriority(value) {
  if (!PRIORITIES.has(value)) throw argumentError("PRIORITY_INVALID", "Situation priority is invalid");
  return value;
}

function requireInputPath(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw argumentError("SITUATION_INPUT_REQUIRED", "Situation input file is required");
  }
  return value;
}

function parseInvocation() {
  const subcommand = args[0] || "list";
  if (!COMMANDS.has(subcommand)) throw argumentError("SITUATION_COMMAND_INVALID", "use list, show, create, update, attach-email, or attach-thread");
  const rest = args.slice(1);

  if (subcommand === "list") {
    const { options, positional } = parseOptions(rest, new Set(["--status", "--priority", "--after"]));
    if (positional.length > 0) throw argumentError("SITUATION_ARGUMENT_INVALID", "situation list does not accept positional arguments");
    const filters = {};
    if (options["--status"] !== undefined) filters.status = requireStatus(options["--status"]);
    if (options["--priority"] !== undefined) filters.priority = requirePriority(options["--priority"]);
    if (options["--after"] !== undefined) filters.after = requireSituationId(options["--after"]);
    return { subcommand, filters };
  }

  if (subcommand === "show") {
    const { options, positional } = parseOptions(rest, new Set());
    if (Object.keys(options).length > 0 || positional.length !== 1) {
      throw argumentError("SITUATION_ARGUMENT_INVALID", "situation show expects one Situation ID");
    }
    return { subcommand, situationId: requireSituationId(positional[0]) };
  }

  if (subcommand === "attach-action" || subcommand === "detach-action") {
    const { options, positional } = parseOptions(rest, new Set(["--input"]));
    if (positional.length > 1) {
      throw argumentError("SITUATION_ARGUMENT_INVALID", `situation ${subcommand} has invalid positional arguments`);
    }
    if (!Object.hasOwn(options, "--input")) throw argumentError("SITUATION_INPUT_REQUIRED", "--input is required");
    const result = {
      subcommand,
      inputPath: requireInputPath(options["--input"]),
    };
    if (positional.length === 1) result.situationId = requireSituationId(positional[0]);
    return result;
  }

  const { options, positional } = parseOptions(rest, new Set(["--input"]));
  const needsSituationId = subcommand !== "create";
  if (positional.length !== (needsSituationId ? 1 : 0)) {
    throw argumentError("SITUATION_ARGUMENT_INVALID", `situation ${subcommand} has invalid positional arguments`);
  }
  if (!Object.hasOwn(options, "--input")) throw argumentError("SITUATION_INPUT_REQUIRED", "--input is required");
  const result = {
    subcommand,
    inputPath: requireInputPath(options["--input"]),
  };
  if (needsSituationId) result.situationId = requireSituationId(positional[0]);
  return result;
}

function parseInputFile(inputPath) {
  const guard = assertAgentWorkspacePath(inputPath, {
    kind: "input",
    onError: (reason, message) => {
      if (reason === "symlink") {
        return new SituationCliError("SITUATION_INPUT_SYMLINK", "Situation input cannot be a symbolic link");
      }
      if (reason === "unreadable") {
        return new SituationCliError("SITUATION_INPUT_UNREADABLE", "Situation input file could not be read");
      }
      if (reason === "not_file") {
        return new SituationCliError("SITUATION_INPUT_INVALID", "Situation input must be a regular file");
      }
      return new SituationCliError("SITUATION_INPUT_FORBIDDEN", message);
    },
  });
  const effectivePath = guard?.canonicalPath || inputPath;
  let stat;
  try {
    stat = lstatSync(effectivePath);
  } catch {
    throw new SituationCliError("SITUATION_INPUT_UNREADABLE", "Situation input file could not be read");
  }
  if (stat.isSymbolicLink()) throw new SituationCliError("SITUATION_INPUT_SYMLINK", "Situation input cannot be a symbolic link");
  if (!stat.isFile()) throw new SituationCliError("SITUATION_INPUT_INVALID", "Situation input must be a regular file");
  if (stat.size > MAX_INPUT_BYTES) throw new SituationCliError("SITUATION_INPUT_TOO_LARGE", "Situation input exceeds the size limit");

  let bytes;
  try {
    bytes = readFileSync(effectivePath);
  } catch {
    throw new SituationCliError("SITUATION_INPUT_UNREADABLE", "Situation input file could not be read");
  }
  if (bytes.byteLength > MAX_INPUT_BYTES) throw new SituationCliError("SITUATION_INPUT_TOO_LARGE", "Situation input exceeds the size limit");

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SituationCliError("SITUATION_INPUT_UTF8_INVALID", "Situation input must be UTF-8 JSON");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SituationCliError("SITUATION_INPUT_JSON_INVALID", "Situation input is not valid JSON");
  }
}

function requireObject(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SituationCliError("SITUATION_INPUT_INVALID", "Situation input must be a JSON object");
  }
  return input;
}

function prevalidateRequest(subcommand, rawInput) {
  const input = requireObject(rawInput);
  if (!isPublicId(input.request_id, "req")) throw new SituationCliError("REQUEST_ID_INVALID", "Situation request_id must be a public req_ ID");
  if (typeof input.actor !== "string" || input.actor.trim() === "") throw new SituationCliError("ACTOR_INVALID", "Situation actor is invalid");
  if (subcommand === "update" || subcommand === "attach-email" || subcommand === "attach-thread") {
    if (!Number.isSafeInteger(input.expected_version) || input.expected_version < 1) {
      throw new SituationCliError("EXPECTED_VERSION_REQUIRED", "Situation expected_version must be a positive integer");
    }
  }
  if (subcommand === "attach-email" && (!Number.isSafeInteger(input.email_id) || input.email_id < 1)) {
    throw new SituationCliError("EMAIL_ID_INVALID", "Situation email_id must be a positive integer");
  }
  if (subcommand === "attach-thread" && (typeof input.thread_id !== "string" || input.thread_id.trim() === "")) {
    throw new SituationCliError("THREAD_ID_INVALID", "Situation thread_id is invalid");
  }
  if (subcommand === "attach-action" || subcommand === "detach-action") {
    if (!isPublicId(input.situation_id, "sit")) {
      throw new SituationCliError("SITUATION_ID_INVALID", "Situation situation_id must be a public sit_ ID");
    }
    if (!Number.isSafeInteger(input.action_item_id) || input.action_item_id < 1) {
      throw new SituationCliError("ACTION_ITEM_ID_INVALID", "Situation action_item_id must be a positive integer");
    }
    if (!Number.isSafeInteger(input.expected_version) || input.expected_version < 0) {
      throw new SituationCliError("EXPECTED_VERSION_REQUIRED", "Situation expected_version must be a non-negative integer");
    }
  }
  return input;
}

function resultFor(subcommand, data, { write }) {
  const descriptors = {
    list: ["SITUATION_LIST_READY", "Situations listed"],
    show: ["SITUATION_SHOW_READY", "Situation loaded"],
    create: ["SITUATION_CREATED", "Situation created"],
    update: ["SITUATION_UPDATED", "Situation updated"],
    "attach-email": ["SITUATION_EMAIL_ATTACHED", "Situation email attached"],
    "attach-thread": ["SITUATION_THREAD_ATTACHED", "Situation thread attached"],
    "attach-action": ["SITUATION_ACTION_ATTACHED", "Situation action attached"],
    "detach-action": ["SITUATION_ACTION_DETACHED", "Situation action detached"],
  };
  const [code, message] = descriptors[subcommand];
  return createAgentResult({
    command: "situation",
    code,
    message,
    data,
    sideEffects: sideEffects({ localRead: true, localWrite: write }),
    retryable: false,
  });
}

async function run() {
  let invocation;
  try {
    invocation = parseInvocation();
  } catch (error) {
    return fail(error);
  }

  let input = null;
  if (invocation.inputPath) {
    try {
      input = prevalidateRequest(invocation.subcommand, parseInputFile(invocation.inputPath));
      if (invocation.situationId && input.situation_id && invocation.situationId !== input.situation_id) {
        throw new SituationCliError("SITUATION_ID_MISMATCH", "Positional situation ID does not match input situation_id");
      }
    } catch (error) {
      return fail(error, { localRead: true });
    }
  }

  let db;
  let databaseStarted = false;
  const readOnly = invocation.subcommand === "list" || invocation.subcommand === "show";
  try {
    databaseStarted = true;
    db = readOnly ? openReadOnlyDb() : getDb();
    if (!readOnly) initSchema(db);
    const audit = createAuditService({ db });
    const service = createSituationService({ db, audit });
    let data;
    if (invocation.subcommand === "list") data = { situations: service.list(invocation.filters) };
    else if (invocation.subcommand === "show") data = service.get(invocation.situationId);
    else if (invocation.subcommand === "create") data = service.create(input);
    else if (invocation.subcommand === "update") data = service.update(invocation.situationId, input);
    else if (invocation.subcommand === "attach-email") data = service.attachEmail(invocation.situationId, input);
    else if (invocation.subcommand === "attach-thread") data = service.attachThread(invocation.situationId, input);
    else if (invocation.subcommand === "attach-action") {
      const operation = "situation_attach_action";
      const requestHash = hashCanonical(operation, 1, {
        situation_id: input.situation_id,
        action_item_id: input.action_item_id,
        expected_version: input.expected_version,
        actor: input.actor,
      });
      const idempotency = createOperationIdempotencyAdapter({ db });
      const state = idempotency.begin({ operationId: input.request_id, operation, requestHash });
      if (state.status === "replay") {
        data = state.response;
      } else if (state.status === "in_progress") {
        throw new SituationCliError("IDEMPOTENCY_IN_PROGRESS", "Situation action attach operation is already in progress");
      } else {
        try {
          const actionItem = updateActionItem(db, input.action_item_id, {
            situation_id: input.situation_id,
            version: input.expected_version,
            actor: input.actor,
          });
          data = {
            situation_id: input.situation_id,
            action_item: actionItem,
            request_id: input.request_id,
            version: actionItem.version,
          };
          idempotency.complete(input.request_id, { response: data, resultId: input.situation_id, resultType: operation });
        } catch (err) {
          try { idempotency.tombstone?.(input.request_id); } catch {}
          throw err;
        }
      }
    } else if (invocation.subcommand === "detach-action") {
      const operation = "situation_detach_action";
      const requestHash = hashCanonical(operation, 1, {
        situation_id: input.situation_id,
        action_item_id: input.action_item_id,
        expected_version: input.expected_version,
        actor: input.actor,
      });
      const idempotency = createOperationIdempotencyAdapter({ db });
      const state = idempotency.begin({ operationId: input.request_id, operation, requestHash });
      if (state.status === "replay") {
        data = state.response;
      } else if (state.status === "in_progress") {
        throw new SituationCliError("IDEMPOTENCY_IN_PROGRESS", "Situation action detach operation is already in progress");
      } else {
        try {
          const current = readActionItem(db, input.action_item_id);
          if (!current) {
            throw new SituationCliError("NOT_FOUND", "Action item not found");
          }
          if (current.situation_id !== input.situation_id) {
            throw new SituationCliError("SITUATION_ACTION_NOT_ATTACHED", "Action item is not attached to this Situation");
          }
          const actionItem = updateActionItem(db, input.action_item_id, {
            situation_id: null,
            version: input.expected_version,
            actor: input.actor,
          });
          data = {
            situation_id: input.situation_id,
            action_item: actionItem,
            request_id: input.request_id,
            version: actionItem.version,
          };
          idempotency.complete(input.request_id, { response: data, resultId: input.situation_id, resultType: operation });
        } catch (err) {
          try { idempotency.tombstone?.(input.request_id); } catch {}
          throw err;
        }
      }
    }
    return emit(resultFor(invocation.subcommand, data, { write: !readOnly }), 0);
  } catch (error) {
    return fail(error, { localRead: databaseStarted, localWrite: databaseStarted && !readOnly });
  } finally {
    if (readOnly) db?.close();
    else if (databaseStarted) closeDb();
  }
}

run().catch((error) => {
  fail(error, { localRead: false, localWrite: false });
});
