#!/usr/bin/env node
/**
 * Local project/topic Context commands for the public `zy-mail topic` CLI.
 *
 * This adapter owns command parsing and bounded JSON input loading, and nothing
 * else. The request rules and the result envelope live in
 * `src/services/topic-requests.js` and the Context service owns persistence.
 * This script never creates an ApiSession or contacts a remote service.
 */
import { lstatSync, readFileSync } from "node:fs";
import { TextDecoder } from "node:util";

import {
  errorAgentResult,
  safeErrorMessage,
  writeAgentResult,
} from "../../src/cli/agent-result.js";
import { closeDb, getDb, initSchema } from "../../src/db/index.js";
import { MIGRATION_INSPECTION_ACTION, safeMigrationDiagnostic } from "../../src/db/migrations/diagnostics.js";
import { openReadOnlyDb, ReadOnlyDbError } from "../../src/db/read-only.js";
import { createAuditService } from "../../src/workspace/audit.js";
import { createContextService } from "../../src/workspace/contexts.js";
import { isPublicId } from "../../src/workspace/ids.js";
import { assertAgentWorkspacePath } from "../../src/services/agent-workspace-path.js";
import {
  safeTopicError,
  TOPIC_COMMAND,
  TOPIC_KINDS,
  TOPIC_STATUSES,
  TOPIC_WRITE_COMMANDS,
  TopicRequestError,
  prevalidateTopicRequest,
  topicResultFor,
  topicSideEffects,
} from "../../src/services/topic-requests.js";

const MAX_INPUT_BYTES = 1024 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const COMMANDS = new Set(["list", "show", "timeline", "create", "revise", "link", "unlink"]);
const AGENT_JSON = process.argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const args = process.argv.slice(2).filter((value) => value !== "--agent-json");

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
  const migration = safeMigrationDiagnostic(error);
  const safe = migration ?? (
    error instanceof ReadOnlyDbError || error?.code === "TOPIC_INPUT_FORBIDDEN"
      ? error
      : safeTopicError(error)
  );
  if (process.env.ZYMAIL_DEBUG === "1") {
    try {
      const rawMsg = error?.stack || error?.message || String(error);
      process.stderr.write(`[zy-mail topic] ${safeErrorMessage(rawMsg)}\n`);
    } catch {
      // Diagnostic stderr reporting must fail open
    }
  }
  return emit(errorAgentResult({
    command: TOPIC_COMMAND,
    error: safe,
    status: migration ? "needs_user_action" : "failed",
    nextAction: migration ? MIGRATION_INSPECTION_ACTION : null,
    sideEffects: topicSideEffects(migration ? { ...effects, localWrite: false } : effects),
    data: safe.details ? { details: safe.details } : {},
  }), migration ? 10 : 1, { forceAgent: true });
}

function argumentError(code, message) {
  return new TopicRequestError(code, message);
}

function requireValue(values, index, option) {
  const value = values[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw argumentError("TOPIC_ARGUMENT_INVALID", `${option} requires a value`);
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
    if (!allowedOptions.has(value)) throw argumentError("TOPIC_ARGUMENT_INVALID", "unknown topic option");
    if (Object.hasOwn(options, value)) throw argumentError("TOPIC_ARGUMENT_INVALID", "duplicate topic option");
    options[value] = requireValue(values, index, value);
    index += 1;
  }
  return { options, positional };
}

function parseLimit(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    throw argumentError("TOPIC_LIMIT_INVALID", "Context page size is invalid");
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw argumentError("TOPIC_LIMIT_INVALID", "Context page size is invalid");
  }
  return limit;
}

function requireContextId(value) {
  if (!isPublicId(value, "ctx")) throw argumentError("TOPIC_ID_INVALID", "Context ID is invalid");
  return value;
}

function requireEventId(value) {
  if (!isPublicId(value, "ce")) throw argumentError("TOPIC_EVENT_ID_INVALID", "Context event cursor is invalid");
  return value;
}

function requireInputPath(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw argumentError("TOPIC_INPUT_REQUIRED", "topic input file is required");
  }
  return value;
}

function requireKind(value) {
  if (!TOPIC_KINDS.includes(value)) throw argumentError("TOPIC_KIND_INVALID", "Context kind is invalid");
  return value;
}

function requireStatus(value) {
  if (!TOPIC_STATUSES.includes(value)) throw argumentError("TOPIC_STATUS_INVALID", "Context status is invalid");
  return value;
}

function requireQuery(value) {
  if (typeof value !== "string" || Array.from(value).length > 200) {
    throw argumentError("TOPIC_QUERY_INVALID", "Context query is invalid");
  }
  return value;
}

function parseInvocation() {
  const subcommand = args[0] || "list";
  if (!COMMANDS.has(subcommand)) {
    throw argumentError("TOPIC_COMMAND_INVALID", "use list, show, timeline, create, revise, link, or unlink");
  }
  const rest = args.slice(1);

  if (subcommand === "list") {
    const { options, positional } = parseOptions(rest, new Set(["--kind", "--status", "--query", "--limit", "--after"]));
    if (positional.length > 0) throw argumentError("TOPIC_ARGUMENT_INVALID", "topic list does not accept positional arguments");
    return {
      subcommand,
      kind: options["--kind"] === undefined ? null : requireKind(options["--kind"]),
      status: options["--status"] === undefined ? null : requireStatus(options["--status"]),
      query: options["--query"] === undefined ? null : requireQuery(options["--query"]),
      limit: options["--limit"] === undefined ? DEFAULT_LIMIT : parseLimit(options["--limit"]),
      after: options["--after"] === undefined ? null : requireContextId(options["--after"]),
    };
  }

  if (subcommand === "show") {
    const { options, positional } = parseOptions(rest, new Set());
    if (Object.keys(options).length > 0 || positional.length !== 1) {
      throw argumentError("TOPIC_ARGUMENT_INVALID", "topic show expects one Context ID");
    }
    return { subcommand, contextId: requireContextId(positional[0]) };
  }

  if (subcommand === "timeline") {
    const { options, positional } = parseOptions(rest, new Set(["--limit", "--after"]));
    if (positional.length !== 1) throw argumentError("TOPIC_ARGUMENT_INVALID", "topic timeline expects one Context ID");
    return {
      subcommand,
      contextId: requireContextId(positional[0]),
      limit: options["--limit"] === undefined ? DEFAULT_LIMIT : parseLimit(options["--limit"]),
      after: options["--after"] === undefined ? null : requireEventId(options["--after"]),
    };
  }

  const { options, positional } = parseOptions(rest, new Set(["--input"]));
  const needsContextId = subcommand !== "create";
  if (positional.length !== (needsContextId ? 1 : 0)) {
    throw argumentError("TOPIC_ARGUMENT_INVALID", `topic ${subcommand} has invalid positional arguments`);
  }
  if (!Object.hasOwn(options, "--input")) throw argumentError("TOPIC_INPUT_REQUIRED", "--input is required");
  const result = { subcommand, inputPath: requireInputPath(options["--input"]) };
  if (needsContextId) result.contextId = requireContextId(positional[0]);
  return result;
}

function parseInputFile(inputPath) {
  const guard = assertAgentWorkspacePath(inputPath, {
    kind: "input",
    onError: (reason, message) => {
      if (reason === "symlink") {
        return new TopicRequestError("TOPIC_INPUT_SYMLINK", "topic input cannot be a symbolic link");
      }
      if (reason === "unreadable") {
        return new TopicRequestError("TOPIC_INPUT_UNREADABLE", "topic input file could not be read");
      }
      if (reason === "not_file") {
        return new TopicRequestError("TOPIC_INPUT_INVALID", "topic input must be a regular file");
      }
      return new TopicRequestError("TOPIC_INPUT_FORBIDDEN", message);
    },
  });
  const effectivePath = guard?.canonicalPath || inputPath;
  let stat;
  try {
    stat = lstatSync(effectivePath);
  } catch {
    throw new TopicRequestError("TOPIC_INPUT_UNREADABLE", "topic input file could not be read");
  }
  if (stat.isSymbolicLink()) throw new TopicRequestError("TOPIC_INPUT_SYMLINK", "topic input cannot be a symbolic link");
  if (!stat.isFile()) throw new TopicRequestError("TOPIC_INPUT_INVALID", "topic input must be a regular file");
  if (stat.size > MAX_INPUT_BYTES) throw new TopicRequestError("TOPIC_INPUT_TOO_LARGE", "topic input exceeds the size limit");

  let bytes;
  try {
    bytes = readFileSync(effectivePath);
  } catch {
    throw new TopicRequestError("TOPIC_INPUT_UNREADABLE", "topic input file could not be read");
  }
  if (bytes.byteLength > MAX_INPUT_BYTES) throw new TopicRequestError("TOPIC_INPUT_TOO_LARGE", "topic input exceeds the size limit");

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new TopicRequestError("TOPIC_INPUT_UTF8_INVALID", "topic input must be UTF-8 JSON");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new TopicRequestError("TOPIC_INPUT_JSON_INVALID", "topic input is not valid JSON");
  }
}

function createDependencies(db) {
  const audit = createAuditService({ db });
  return createContextService({ db, audit });
}

async function run() {
  let invocation;
  try {
    invocation = parseInvocation();
  } catch (error) {
    return fail(error, { localRead: false, localWrite: false });
  }

  let input = null;
  if (invocation.inputPath) {
    try {
      input = prevalidateTopicRequest(invocation.subcommand, parseInputFile(invocation.inputPath), invocation.contextId);
    } catch (error) {
      return fail(error, { localRead: true, localWrite: false });
    }
  }

  let db;
  let databaseStarted = false;
  const readOnly = !TOPIC_WRITE_COMMANDS.includes(invocation.subcommand);
  try {
    databaseStarted = true;
    db = readOnly ? openReadOnlyDb() : getDb();
    if (!readOnly) initSchema(db);
    const service = createDependencies(db);
    let data;
    if (invocation.subcommand === "list") {
      const contexts = service.list({
        kind: invocation.kind,
        status: invocation.status,
        query: invocation.query,
        after: invocation.after,
        limit: invocation.limit,
      });
      data = { contexts };
    } else if (invocation.subcommand === "show") {
      data = service.get(invocation.contextId);
    } else if (invocation.subcommand === "timeline") {
      data = { events: service.timeline({ context_id: invocation.contextId, after: invocation.after, limit: invocation.limit }) };
    } else if (invocation.subcommand === "create") {
      data = service.create(input);
    } else if (invocation.subcommand === "revise") {
      data = service.revise(input);
    } else if (invocation.subcommand === "link") {
      data = service.link(input);
    } else {
      data = service.unlink(input);
    }
    return emit(topicResultFor(invocation.subcommand, data), 0);
  } catch (error) {
    const writes = TOPIC_WRITE_COMMANDS.includes(invocation.subcommand);
    return fail(error, { localRead: databaseStarted, localWrite: databaseStarted && writes });
  } finally {
    if (readOnly) db?.close();
    else if (databaseStarted) closeDb();
  }
}

run().catch((error) => {
  fail(error, { localRead: false, localWrite: false });
});
