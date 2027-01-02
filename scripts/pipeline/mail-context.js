#!/usr/bin/env node
/**
 * Read a safe, bounded email or thread DTO for an external Agent.
 *
 * Usage:
 *   zy-mail mail context (--email <positive-id> | --thread <thread-id> |
 *     --email <id> --thread <same-thread-id>) [--max-chars <1..20000>]
 *     [--include-attachments] [--agent-json]
 */
import { ensureReadable, closeDb } from "../../src/db/index.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { paths } from "../../src/paths.js";
import { createAgentResult, errorAgentResult, safeErrorMessage, writeAgentResult } from "../../src/cli/agent-result.js";
import { createAgentContextService } from "../../src/workspace/agent-context.js";
import { inspectMailPreflight } from "../../src/cli/mail-preflight.js";

const COMMAND = "mail";
const MAX_CHARS = 20_000;
const rawArgs = process.argv.slice(2);
const agentJson = rawArgs.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";

const SAFE_MESSAGES = Object.freeze({
  MAIL_CONTEXT_SUBCOMMAND_INVALID: "mail context requires the context subcommand",
  MAIL_CONTEXT_ARGUMENT_INVALID: "mail context arguments are invalid",
  MAIL_CONTEXT_SELECTOR_REQUIRED: "mail context requires an email or thread selector",
  MAIL_CONTEXT_EMAIL_ID_INVALID: "email selector is invalid",
  MAIL_CONTEXT_THREAD_ID_INVALID: "thread selector is invalid",
  MAIL_CONTEXT_MAX_CHARS_INVALID: "max_chars is invalid",
  MAIL_CONTEXT_OPTION_DUPLICATE: "mail context arguments are duplicated",
  MAIL_PREFLIGHT_ARGUMENT_INVALID: "mail preflight arguments are invalid",
  MAIL_PREFLIGHT_FAILED: "mail preflight could not be read",
  AGENT_CONTEXT_EMAIL_ID_INVALID: "email selector is invalid",
  AGENT_CONTEXT_EMAIL_NOT_FOUND: "Email is not available",
  AGENT_CONTEXT_THREAD_ID_INVALID: "thread selector is invalid",
  AGENT_CONTEXT_THREAD_NOT_FOUND: "Thread is not available",
  AGENT_CONTEXT_SELECTOR_REQUIRED: "mail context requires an email or thread selector",
  AGENT_CONTEXT_SELECTOR_CONFLICT: "email and thread selectors conflict",
  AGENT_CONTEXT_LIMIT_INVALID: "max_chars is invalid",
  AGENT_CONTEXT_OPTION_INVALID: "mail context arguments are invalid",
  SPAM_BLOCKED: "Spam emails are blocked from agent access",
});

function commandError(code) {
  return Object.assign(new Error(SAFE_MESSAGES[code] || SAFE_MESSAGES.MAIL_CONTEXT_ARGUMENT_INVALID), { code });
}

function requireValue(args, index, code) {
  const value = args[index + 1];
  if (value === undefined || value === "" || value.startsWith("--")) throw commandError(code);
  return value;
}

function parsePositiveInteger(value, code) {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) throw commandError(code);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw commandError(code);
  return number;
}

function parseThreadId(value) {
  if (typeof value !== "string") throw commandError("MAIL_CONTEXT_THREAD_ID_INVALID");
  const normalized = value.trim();
  if (!normalized || normalized.length > 512 || /[\0\r\n]/.test(normalized)) {
    throw commandError("MAIL_CONTEXT_THREAD_ID_INVALID");
  }
  return normalized;
}

function parseArgs(args) {
  if (args[0] !== "context") throw commandError("MAIL_CONTEXT_SUBCOMMAND_INVALID");

  let emailId = null;
  let threadId = null;
  let maxChars;
  let includeAttachments = false;
  const seen = new Set();

  for (let index = 1; index < args.length; index += 1) {
    const flag = args[index];
    if (!flag || !flag.startsWith("--")) throw commandError("MAIL_CONTEXT_ARGUMENT_INVALID");
    if (seen.has(flag)) throw commandError("MAIL_CONTEXT_OPTION_DUPLICATE");
    seen.add(flag);

    if (flag === "--agent-json") continue;
    if (flag === "--include-attachments") {
      includeAttachments = true;
      continue;
    }
    if (flag === "--email") {
      emailId = parsePositiveInteger(requireValue(args, index, "MAIL_CONTEXT_EMAIL_ID_INVALID"), "MAIL_CONTEXT_EMAIL_ID_INVALID");
      index += 1;
      continue;
    }
    if (flag === "--thread") {
      threadId = parseThreadId(requireValue(args, index, "MAIL_CONTEXT_THREAD_ID_INVALID"));
      index += 1;
      continue;
    }
    if (flag === "--max-chars") {
      maxChars = parsePositiveInteger(requireValue(args, index, "MAIL_CONTEXT_MAX_CHARS_INVALID"), "MAIL_CONTEXT_MAX_CHARS_INVALID");
      if (maxChars > MAX_CHARS) throw commandError("MAIL_CONTEXT_MAX_CHARS_INVALID");
      index += 1;
      continue;
    }
    throw commandError("MAIL_CONTEXT_ARGUMENT_INVALID");
  }

  if (emailId === null && threadId === null) throw commandError("MAIL_CONTEXT_SELECTOR_REQUIRED");
  return { emailId, threadId, maxChars, includeAttachments };
}

function parsePreflightArgs(args) {
  const rest = args.slice(1);
  if (rest.some((value) => value !== "--agent-json")) {
    throw commandError("MAIL_PREFLIGHT_ARGUMENT_INVALID");
  }
  return { subcommand: "preflight" };
}

function serviceOptions(parsed) {
  return {
    ...(parsed.maxChars === undefined ? {} : { max_chars: parsed.maxChars }),
    ...(parsed.includeAttachments ? { include_attachments: true } : {}),
  };
}

function readContext(db, parsed) {
  const service = createAgentContextService({ db });
  const options = serviceOptions(parsed);
  if (parsed.emailId !== null && parsed.threadId !== null) {
    return service.readThread({ email_id: parsed.emailId, thread_id: parsed.threadId, ...options });
  }
  if (parsed.threadId !== null) return service.readThread({ thread_id: parsed.threadId, ...options });
  return service.readEmail({ email_id: parsed.emailId, ...options });
}

function safeError(error) {
  const rawCode = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(error.code)
    ? error.code
    : "";
  const code = Object.hasOwn(SAFE_MESSAGES, rawCode) ? rawCode : "MAIL_CONTEXT_FAILED";
  const message = SAFE_MESSAGES[code] || "Mail context command failed";
  const safe = Object.assign(new Error(message), { code, retryable: false });
  if (code === "MAIL_CONTEXT_FAILED") {
    safe.details = {
      cause_code: rawCode || error?.code || error?.name || "UNKNOWN_ERROR",
      cause_message: safeErrorMessage(error?.message || error || "Unknown error"),
    };
  }
  return safe;
}

function emit(result, exitCode) {
  if (agentJson) return writeAgentResult(result, { exitCode });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = exitCode;
  return result;
}

async function main() {
  if (rawArgs[0] === "preflight") {
    try {
      parsePreflightArgs(rawArgs);
      const data = await inspectMailPreflight();
      const result = createAgentResult({
        command: COMMAND,
        code: "MAIL_PREFLIGHT_READY",
        message: "Mail preflight is ready",
        data,
        warnings: data.warnings,
        sideEffects: { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false },
        retryable: false,
      });
      return emit(result, 0);
    } catch (error) {
      const safe = safeError(error);
      const result = errorAgentResult({
        command: COMMAND,
        error: safe,
        sideEffects: { localRead: false, localWrite: false, remoteRead: false, remoteWrite: false },
        data: safe.details ? { details: safe.details } : {},
        nextAction: { code: "INSPECT_USAGE", command: "zy-mail mail preflight --help --agent-json" },
      });
      return emit(result, 1);
    }
  }

  let parsed;
  try {
    parsed = parseArgs(rawArgs);
  } catch (error) {
    const safe = safeError(error);
    if (process.env.ZYMAIL_DEBUG === "1") {
      try {
        process.stderr.write(`[zy-mail mail-context] ${safeErrorMessage(error?.stack || error?.message || error)}\n`);
      } catch {}
    }
    const result = errorAgentResult({
      command: COMMAND,
      error: safe,
      sideEffects: { localRead: false, localWrite: false, remoteRead: false, remoteWrite: false },
      data: safe.details ? { details: safe.details } : {},
      nextAction: { code: "INSPECT_USAGE", command: "zy-mail mail context --help --agent-json" },
    });
    return emit(result, 1);
  }

  let db;
  try {
    // A context read must not be able to write, and the declaration below
    // says so. Opening through getDb() created the data directory and switched
    // the file to WAL, which is a write even though no row ever changed.
    db = openReadOnlyDb(paths.db);
    ensureReadable(db);
    const data = readContext(db, parsed);
    const result = createAgentResult({
      command: COMMAND,
      code: "MAIL_CONTEXT_READY",
      message: "Mail context is ready",
      data,
      sideEffects: { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false },
    });
    return emit(result, 0);
  } catch (error) {
    const safe = safeError(error);
    if (process.env.ZYMAIL_DEBUG === "1") {
      try {
        process.stderr.write(`[zy-mail mail-context] ${safeErrorMessage(error?.stack || error?.message || error)}\n`);
      } catch {}
    }
    const nextAction = safe.code === "AGENT_CONTEXT_EMAIL_NOT_FOUND" || safe.code === "AGENT_CONTEXT_THREAD_NOT_FOUND"
      ? { code: "SEARCH_FIRST", command: "zy-mail query search --limit 10 --agent-json" }
      : { code: "INSPECT_USAGE", command: "zy-mail mail context --help --agent-json" };
    const result = errorAgentResult({
      command: COMMAND,
      error: safe,
      sideEffects: { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false },
      data: safe.details ? { details: safe.details } : {},
      nextAction,
    });
    return emit(result, 1);
  } finally {
    if (db) closeDb();
  }
}

await main();

export { MAX_CHARS, parseArgs, parsePreflightArgs };
