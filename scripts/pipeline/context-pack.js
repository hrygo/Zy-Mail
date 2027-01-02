#!/usr/bin/env node
/**
 * Build a bounded local context pack for an external Agent.
 *
 * This adapter owns command parsing, safe JSON input loading and the
 * command-result-v1 envelope. Context selection and output sanitization remain
 * in the workspace Context Pack service; this script never contacts Coremail,
 * opens a browser, schedules an Agent or invokes a remote service.
 */
import { lstatSync, readFileSync } from "node:fs";
import { TextDecoder } from "node:util";

import {
  createAgentResult,
  errorAgentResult,
  safeErrorMessage,
  writeAgentResult,
} from "../../src/cli/agent-result.js";
import { createDatabase } from "../../src/db/driver.js";
import { readMigrationState } from "../../src/db/migrations/runner.js";
import { ArgumentError, parseStrictArgs } from "../../src/operations/args.js";
import { paths } from "../../src/paths.js";
import { assertAgentWorkspacePath } from "../../src/services/agent-workspace-path.js";
import {
  ContextBundleError,
  HARD_BUNDLE_MAX_BYTES,
  HARD_BUNDLE_MAX_CHARS,
  HARD_BUNDLE_MAX_EMAILS,
  MIN_BUNDLE_MAX_BYTES,
  MIN_BUNDLE_MAX_CHARS,
  readContextBundle,
} from "../../src/services/agent-context-bundle.js";
import { isMainModule } from "../../src/cli/main-module.js";

const COMMAND = "context";
const MAX_INPUT_BYTES = 1024 * 1024;
const rawArgs = process.argv.slice(2);
const AGENT_JSON = rawArgs.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";

const SAFE_MESSAGES = Object.freeze({
  CONTEXT_PACK_SUBCOMMAND_INVALID: "context pack requires the pack subcommand",
  CONTEXT_PACK_ARGUMENT_INVALID: "context pack command arguments are invalid",
  CONTEXT_PACK_OPTION_DUPLICATE: "context pack command arguments are duplicated",
  CONTEXT_PACK_INPUT_REQUIRED: "context pack input file is required",
  CONTEXT_PACK_INPUT_UNREADABLE: "context pack input file could not be read",
  CONTEXT_PACK_INPUT_SYMLINK: "context pack input cannot be a symbolic link",
  CONTEXT_PACK_INPUT_FORBIDDEN: "context pack input path is outside the allowed working directory",
  CONTEXT_PACK_INPUT_INVALID: "context pack input must be a JSON object",
  CONTEXT_PACK_INPUT_TOO_LARGE: "context pack input exceeds the size limit",
  CONTEXT_PACK_INPUT_UTF8_INVALID: "context pack input must be UTF-8 JSON",
  CONTEXT_PACK_INPUT_JSON_INVALID: "context pack input is not valid JSON",
  CONTEXT_PACK_FIELD_UNKNOWN: "context pack input contains an unknown field",
  CONTEXT_PACK_SELECTOR_REQUIRED: "context pack requires at least one explicit selector",
  CONTEXT_PACK_EMAIL_ID_INVALID: "context pack email selector is invalid",
  CONTEXT_PACK_THREAD_ID_INVALID: "context pack thread selector is invalid",
  CONTEXT_PACK_SITUATION_ID_INVALID: "context pack situation selector is invalid",
  CONTEXT_PACK_KNOWLEDGE_INVALID: "context pack knowledge selector is invalid",
  CONTEXT_PACK_KNOWLEDGE_DUPLICATE: "context pack knowledge selectors are duplicated",
  CONTEXT_PACK_PRINCIPAL_REQUIRED: "context pack knowledge selector requires a principal and scope",
  CONTEXT_PACK_PRINCIPAL_INVALID: "context pack principal is invalid",
  CONTEXT_PACK_LIMIT_INVALID: "context pack limit is invalid",
  CONTEXT_PACK_OPTION_INVALID: "context pack option is invalid",
  CONTEXT_PACK_MAIL_INVALID: "context pack mail context is invalid",
  CONTEXT_PACK_SITUATION_INVALID: "context pack situation context is invalid",
  CONTEXT_PACK_CONTEXT_ID_INVALID: "context pack context selector is invalid",
  CONTEXT_PACK_CONTEXT_INVALID: "context pack context context is invalid",
  CONTEXT_PACK_SCHEMA_NOT_READY: "context pack requires a current local schema",
  AGENT_CONTEXT_EMAIL_ID_INVALID: "context pack email selector is invalid",
  AGENT_CONTEXT_EMAIL_NOT_FOUND: "Email is not available",
  AGENT_CONTEXT_THREAD_ID_INVALID: "context pack thread selector is invalid",
  AGENT_CONTEXT_THREAD_NOT_FOUND: "Thread is not available",
  AGENT_CONTEXT_SELECTOR_REQUIRED: "context pack requires an email or thread selector",
  AGENT_CONTEXT_SELECTOR_CONFLICT: "context pack email and thread selectors conflict",
  AGENT_CONTEXT_LIMIT_INVALID: "context pack limit is invalid",
  AGENT_CONTEXT_OPTION_INVALID: "context pack option is invalid",
  SITUATION_ID_INVALID: "context pack situation selector is invalid",
  SITUATION_NOT_FOUND: "Situation is not available",
  CONTEXT_ID_INVALID: "context pack context selector is invalid",
  CONTEXT_NOT_FOUND: "Context is not available",
  KNOWLEDGE_ENTRY_NOT_FOUND: "Knowledge entry is not available",
  CONTEXT_PACK_COMMAND_FAILED: "Context pack command failed",
  CONTEXT_BUNDLE_INPUT_INVALID: "context bundle options are invalid",
  CONTEXT_BUNDLE_SELECTOR_REQUIRED: "context bundle requires one of --email, --thread, or --topic",
  CONTEXT_BUNDLE_SELECTOR_CONFLICT: "context bundle accepts only one of --email, --thread, or --topic",
  CONTEXT_BUNDLE_EMAIL_ID_INVALID: "email selector must be a positive integer",
  CONTEXT_BUNDLE_THREAD_ID_INVALID: "thread selector must be a bounded non-empty string",
  CONTEXT_BUNDLE_TOPIC_INVALID: "topic selector must be a bounded non-empty string",
  CONTEXT_BUNDLE_LIMIT_INVALID: `bundle bounds must stay within max-emails 1..${HARD_BUNDLE_MAX_EMAILS}, max-chars ${MIN_BUNDLE_MAX_CHARS}..${HARD_BUNDLE_MAX_CHARS}, and max-bytes ${MIN_BUNDLE_MAX_BYTES}..${HARD_BUNDLE_MAX_BYTES}`,
  CONTEXT_BUNDLE_EMAIL_NOT_FOUND: "Email is not available",
  CONTEXT_BUNDLE_THREAD_NOT_FOUND: "Thread is not available",
  CONTEXT_BUNDLE_TOPIC_NOT_FOUND: "No matching topic context or emails found",
  CONTEXT_BUNDLE_SCHEMA_NOT_READY: "context bundle requires a current local schema",
  SPAM_BLOCKED: "Spam emails are blocked from agent access",
});

const BUNDLE_ARG_SPEC = {
  options: {
    "--email": { type: "integer", min: 1 },
    "--thread": { type: "string", maxLength: 512 },
    "--topic": { type: "string", maxLength: 200 },
    "--max-emails": { type: "integer", min: 1, max: HARD_BUNDLE_MAX_EMAILS },
    "--max-chars": { type: "integer", min: MIN_BUNDLE_MAX_CHARS, max: HARD_BUNDLE_MAX_CHARS },
    "--max-bytes": { type: "integer", min: MIN_BUNDLE_MAX_BYTES, max: HARD_BUNDLE_MAX_BYTES },
    "--include-attachments": { type: "boolean" },
    "--no-attachments": { type: "boolean" },
    "--include-knowledge": { type: "boolean" },
    "--no-knowledge": { type: "boolean" },
    "--agent-json": { type: "boolean" },
  },
  positionals: [],
};

function parseBundleArgs(args) {
  let parsed;
  try {
    parsed = parseStrictArgs(args.slice(1), BUNDLE_ARG_SPEC);
  } catch (error) {
    if (error instanceof ArgumentError) {
      const code = error.path === "--email"
        ? "CONTEXT_BUNDLE_EMAIL_ID_INVALID"
        : error.path === "--thread"
          ? "CONTEXT_BUNDLE_THREAD_ID_INVALID"
          : error.path === "--topic"
            ? "CONTEXT_BUNDLE_TOPIC_INVALID"
            : (error.path === "--max-emails" || error.path === "--max-chars" || error.path === "--max-bytes")
              ? "CONTEXT_BUNDLE_LIMIT_INVALID"
              : "CONTEXT_BUNDLE_INPUT_INVALID";
      const safe = new ContextBundleError(code, SAFE_MESSAGES[code], {
        details: error.details?.allowed ? { allowed_options: error.details.allowed } : undefined,
        nextAction: { code: "INSPECT_USAGE", command: "zy-mail context bundle --help --agent-json" },
      });
      throw safe;
    }
    throw error;
  }

  const { values, provided } = parsed;
  if (provided.has("--include-attachments") && provided.has("--no-attachments")) {
    throw new ContextBundleError("CONTEXT_BUNDLE_INPUT_INVALID", "Cannot combine --include-attachments and --no-attachments", {
      nextAction: { code: "INSPECT_USAGE", command: "zy-mail context bundle --help --agent-json" },
    });
  }
  if (provided.has("--include-knowledge") && provided.has("--no-knowledge")) {
    throw new ContextBundleError("CONTEXT_BUNDLE_INPUT_INVALID", "Cannot combine --include-knowledge and --no-knowledge", {
      nextAction: { code: "INSPECT_USAGE", command: "zy-mail context bundle --help --agent-json" },
    });
  }

  const selectorCount = ["--email", "--thread", "--topic"].filter((flag) => provided.has(flag)).length;
  if (selectorCount === 0) {
    throw new ContextBundleError("CONTEXT_BUNDLE_SELECTOR_REQUIRED", SAFE_MESSAGES.CONTEXT_BUNDLE_SELECTOR_REQUIRED, {
      nextAction: { code: "INSPECT_USAGE", command: "zy-mail context bundle --help --agent-json" },
    });
  }
  if (selectorCount > 1) {
    throw new ContextBundleError("CONTEXT_BUNDLE_SELECTOR_CONFLICT", SAFE_MESSAGES.CONTEXT_BUNDLE_SELECTOR_CONFLICT, {
      nextAction: { code: "INSPECT_USAGE", command: "zy-mail context bundle --help --agent-json" },
    });
  }

  if (provided.has("--thread") && (!values["--thread"].trim() || /[\0\r\n]/u.test(values["--thread"]))) {
    throw new ContextBundleError("CONTEXT_BUNDLE_THREAD_ID_INVALID", SAFE_MESSAGES.CONTEXT_BUNDLE_THREAD_ID_INVALID, {
      nextAction: { code: "INSPECT_USAGE", command: "zy-mail context bundle --help --agent-json" },
    });
  }
  if (provided.has("--topic") && (!values["--topic"].trim() || /[\0\r\n]/u.test(values["--topic"]))) {
    throw new ContextBundleError("CONTEXT_BUNDLE_TOPIC_INVALID", SAFE_MESSAGES.CONTEXT_BUNDLE_TOPIC_INVALID, {
      nextAction: { code: "INSPECT_USAGE", command: "zy-mail context bundle --help --agent-json" },
    });
  }

  return {
    emailId: provided.has("--email") ? values["--email"] : null,
    threadId: provided.has("--thread") ? values["--thread"].trim() : null,
    topic: provided.has("--topic") ? values["--topic"].trim() : null,
    maxEmails: values["--max-emails"],
    maxChars: values["--max-chars"],
    maxBytes: values["--max-bytes"],
    includeAttachments: provided.has("--no-attachments") ? false : true,
    includeKnowledge: provided.has("--no-knowledge") ? false : true,
  };
}

class ContextPackCliError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ContextPackCliError";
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

function argumentError(code, message) {
  return new ContextPackCliError(code, message);
}

function requireInputPath(args, index) {
  const value = args[index + 1];
  if (value === undefined || value === "" || value.startsWith("--")) {
    throw argumentError("CONTEXT_PACK_INPUT_REQUIRED", "--input requires a value");
  }
  return value;
}

function parseArgs(args) {
  if (args[0] !== "pack") throw argumentError("CONTEXT_PACK_SUBCOMMAND_INVALID", "use pack");

  let inputPath = null;
  const seen = new Set();
  for (let index = 1; index < args.length; index += 1) {
    const flag = args[index];
    if (!flag || !flag.startsWith("--")) throw argumentError("CONTEXT_PACK_ARGUMENT_INVALID", "context pack does not accept positional arguments");
    if (seen.has(flag)) throw argumentError("CONTEXT_PACK_OPTION_DUPLICATE", "context pack options must be unique");
    seen.add(flag);

    if (flag === "--agent-json") continue;
    if (flag === "--input") {
      inputPath = requireInputPath(args, index);
      index += 1;
      continue;
    }
    throw argumentError("CONTEXT_PACK_ARGUMENT_INVALID", "unknown context pack option");
  }

  if (inputPath === null) throw argumentError("CONTEXT_PACK_INPUT_REQUIRED", "--input is required");
  return { inputPath };
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function parseInputFile(inputPath) {
  const guard = assertAgentWorkspacePath(inputPath, {
    kind: "input",
    onError: (reason, message) => {
      if (reason === "symlink") {
        return new ContextPackCliError("CONTEXT_PACK_INPUT_SYMLINK", "context pack input cannot be a symbolic link");
      }
      if (reason === "unreadable") {
        return new ContextPackCliError("CONTEXT_PACK_INPUT_UNREADABLE", "context pack input file could not be read");
      }
      if (reason === "not_file") {
        return new ContextPackCliError("CONTEXT_PACK_INPUT_INVALID", "context pack input must be a regular file");
      }
      return new ContextPackCliError("CONTEXT_PACK_INPUT_FORBIDDEN", message);
    },
  });
  const effectivePath = guard?.canonicalPath || inputPath;
  let stat;
  try {
    stat = lstatSync(effectivePath);
  } catch {
    throw new ContextPackCliError("CONTEXT_PACK_INPUT_UNREADABLE", "context pack input file could not be read");
  }
  if (stat.isSymbolicLink()) throw new ContextPackCliError("CONTEXT_PACK_INPUT_SYMLINK", "context pack input cannot be a symbolic link");
  if (!stat.isFile()) throw new ContextPackCliError("CONTEXT_PACK_INPUT_INVALID", "context pack input must be a regular file");
  if (stat.size > MAX_INPUT_BYTES) throw new ContextPackCliError("CONTEXT_PACK_INPUT_TOO_LARGE", "context pack input exceeds the size limit");

  let bytes;
  try {
    bytes = readFileSync(effectivePath);
  } catch {
    throw new ContextPackCliError("CONTEXT_PACK_INPUT_UNREADABLE", "context pack input file could not be read");
  }
  if (bytes.byteLength > MAX_INPUT_BYTES) throw new ContextPackCliError("CONTEXT_PACK_INPUT_TOO_LARGE", "context pack input exceeds the size limit");

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ContextPackCliError("CONTEXT_PACK_INPUT_UTF8_INVALID", "context pack input must be UTF-8 JSON");
  }
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    throw new ContextPackCliError("CONTEXT_PACK_INPUT_JSON_INVALID", "context pack input is not valid JSON");
  }
  if (!isPlainObject(input)) throw new ContextPackCliError("CONTEXT_PACK_INPUT_INVALID", "context pack input must be a JSON object");
  return input;
}

async function loadServiceModules() {
  // Agent context imports the user configuration for shared address parsing.
  // Suppress only that optional missing-config notice so a read-only command
  // never leaks ZYMAIL_HOME or another path to stderr.
  const originalConsoleError = console.error;
  console.error = (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("[config] No ")) return;
    originalConsoleError(...args);
  };
  try {
    const modules = await Promise.all([
      import("../../src/workspace/agent-context.js"),
      import("../../src/workspace/audit.js"),
      import("../../src/workspace/context-pack.js"),
      import("../../src/workspace/situations.js"),
      import("../../src/workspace/contexts.js"),
      import("../../src/knowledge/read.js"),
    ]);
    return {
      agentContext: modules[0],
      audit: modules[1],
      contextPack: modules[2],
      situations: modules[3],
      contexts: modules[4],
      knowledgeRead: modules[5],
    };
  } finally {
    console.error = originalConsoleError;
  }
}


async function createContextPack(db) {
  const services = await loadServiceModules();
  const audit = services.audit.createAuditService({ db });
  const agentContextService = services.agentContext.createAgentContextService({ db });
  const situationService = services.situations.createSituationService({ db, audit });
  const contextService = services.contexts.createContextService({ db, audit });
  // The pack reads knowledge through the same reader the search uses, so the
  // two cannot answer the same question differently. The knowledge service
  // this command used to build is not wired in any more.
  const readService = services.knowledgeRead.createReadService({ db });
  return services.contextPack.createContextPackService({ db, agentContextService, situationService, readService, contextService });
}

function safeError(error) {
  const rawCode = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(error.code)
    ? error.code
    : "CONTEXT_PACK_COMMAND_FAILED";
  const code = Object.hasOwn(SAFE_MESSAGES, rawCode) ? rawCode : "CONTEXT_PACK_COMMAND_FAILED";
  const safe = Object.assign(new Error(SAFE_MESSAGES[code] || "Context pack command failed"), { code, retryable: false });
  if (error?.nextAction) {
    safe.nextAction = error.nextAction;
  } else if (new Set([
    "CONTEXT_PACK_SUBCOMMAND_INVALID",
    "CONTEXT_PACK_ARGUMENT_INVALID",
    "CONTEXT_PACK_OPTION_DUPLICATE",
    "CONTEXT_PACK_INPUT_REQUIRED",
  ]).has(code)) {
    safe.nextAction = { code: "INSPECT_USAGE", command: "zy-mail help context --agent-json" };
  } else if (new Set([
    "AGENT_CONTEXT_EMAIL_NOT_FOUND",
    "AGENT_CONTEXT_THREAD_NOT_FOUND",
    "CONTEXT_NOT_FOUND",
  ]).has(code)) {
    safe.nextAction = { code: "SEARCH_FIRST", command: "zy-mail query search --limit 10 --agent-json" };
  }
  if (error?.details?.allowed_options) {
    safe.details = { allowed_options: error.details.allowed_options };
  } else if (code === "CONTEXT_PACK_COMMAND_FAILED") {
    safe.details = {
      cause_code: rawCode || error?.code || error?.name || "UNKNOWN_ERROR",
      cause_message: safeErrorMessage(error?.message || error || "Unknown error"),
    };
  }
  return safe;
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
  const safe = safeError(error);
  if (process.env.ZYMAIL_DEBUG === "1") {
    try {
      const rawMsg = error?.stack || error?.message || String(error);
      process.stderr.write(`[zy-mail context] ${safeErrorMessage(rawMsg)}\n`);
    } catch {
      // Diagnostic stderr reporting must fail open
    }
  }
  return emit(errorAgentResult({
    command: COMMAND,
    error: safe,
    sideEffects: sideEffects(effects),
    data: safe.details ? { details: safe.details } : {},
    nextAction: safe.nextAction || null,
  }), 1, { forceAgent: true });
}

async function main() {
  if (rawArgs[0] === "bundle") {
    let bundleArgs;
    try {
      bundleArgs = parseBundleArgs(rawArgs);
    } catch (error) {
      return fail(error, { localRead: false });
    }

    let db;
    let localReadStarted = false;
    try {
      localReadStarted = true;
      const migrationState = readMigrationState({ dbPath: paths.db });
      if (migrationState.status !== "current") {
        throw new ContextBundleError("CONTEXT_BUNDLE_SCHEMA_NOT_READY", SAFE_MESSAGES.CONTEXT_BUNDLE_SCHEMA_NOT_READY, {
          nextAction: { code: "CHECK_MIGRATION_STATUS", command: "zy-mail migrate --dry-run --agent-json" },
        });
      }
      db = createDatabase(paths.db, { readonly: true });
      const data = readContextBundle(db, {
        ...bundleArgs,
        attachmentRoot: paths.attachments,
      });
      return emit(createAgentResult({
        command: COMMAND,
        code: "CONTEXT_BUNDLE_READY",
        message: "Context bundle is ready",
        data,
        sideEffects: sideEffects({ localRead: true }),
        retryable: false,
      }), 0);
    } catch (error) {
      return fail(error, { localRead: localReadStarted });
    } finally {
      try { db?.close(); } catch {}
    }
  }

  let parsed;
  let input;
  try {
    parsed = parseArgs(rawArgs);
    input = parseInputFile(parsed.inputPath);
  } catch (error) {
    const inputReadAttempted = new Set([
      "CONTEXT_PACK_INPUT_UNREADABLE",
      "CONTEXT_PACK_INPUT_SYMLINK",
      "CONTEXT_PACK_INPUT_FORBIDDEN",
      "CONTEXT_PACK_INPUT_INVALID",
      "CONTEXT_PACK_INPUT_TOO_LARGE",
      "CONTEXT_PACK_INPUT_UTF8_INVALID",
      "CONTEXT_PACK_INPUT_JSON_INVALID",
    ]).has(error?.code);
    return fail(error, { localRead: inputReadAttempted });
  }

  let db;
  let localReadStarted = false;
  try {
    localReadStarted = true;
    const migrationState = readMigrationState({ dbPath: paths.db });
    if (migrationState.status !== "current") {
      throw new ContextPackCliError("CONTEXT_PACK_SCHEMA_NOT_READY", "context pack requires a current local schema");
    }
    // Context Pack is an external-Agent read adapter. Open the already-checked
    // database directly in read-only mode so this command cannot create the
    // parent directory, switch journal mode, or initialize WAL sidecars.
    db = createDatabase(paths.db, { readonly: true });
    const data = (await createContextPack(db)).getContextPack(input);
    return emit(createAgentResult({
      command: COMMAND,
      code: "CONTEXT_PACK_READY",
      message: "Context pack is ready",
      data,
      sideEffects: sideEffects({ localRead: true }),
      retryable: false,
    }), 0);
  } catch (error) {
    return fail(error, { localRead: localReadStarted });
  } finally {
    try { db?.close(); } catch {}
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    fail(error, { localRead: false });
  });
}

export { MAX_INPUT_BYTES, parseArgs, parseBundleArgs, parseInputFile };
