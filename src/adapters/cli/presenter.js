import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { assertContract, contractVersion } from "../../contracts/index.js";
import { redactText } from "../../install/result.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const PACKAGE_VERSION = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")).version;

export const ACTUAL_SIDE_EFFECT_KEYS = Object.freeze([
  "local_read",
  "remote_read",
  "local_write",
  "remote_write",
  "external_notification",
  "destructive_remote",
]);

const SIDE_EFFECT_CLASSES = Object.freeze({
  READ_LOCAL: "local_read",
  READ_REMOTE: "remote_read",
  WRITE_LOCAL: "local_write",
  WRITE_REMOTE: "remote_write",
  NOTIFY_EXTERNAL: "external_notification",
  DESTRUCTIVE_REMOTE: "destructive_remote",
});

const DEFAULT_SIDE_EFFECTS = Object.freeze(Object.fromEntries(
  ACTUAL_SIDE_EFFECT_KEYS.map((key) => [key, false]),
));

const STATUS_CODES = Object.freeze({
  ready: "OK",
  needs_user_action: "NEEDS_USER_ACTION",
  blocked: "BLOCKED",
  failed: "COMMAND_FAILED",
  sent_unverified: "SENT_UNVERIFIED",
});

function normalizeKey(key) {
  return String(key).replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/**
 * Convert actual effects from either camelCase flags or contract snake_case
 * flags. This describes what happened in this invocation, not what a command
 * could theoretically do.
 */
export function actualSideEffects(flags = {}) {
  const result = { ...DEFAULT_SIDE_EFFECTS };
  if (Array.isArray(flags)) {
    for (const effectClass of flags) {
      const key = SIDE_EFFECT_CLASSES[effectClass];
      if (key) result[key] = true;
    }
    return result;
  }
  if (flags.classes) return actualSideEffects(flags.classes);
  for (const key of ACTUAL_SIDE_EFFECT_KEYS) {
    const camel = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
    if (flags[key] === true || flags[camel] === true) result[key] = true;
  }
  for (const [key, value] of Object.entries(flags)) {
    const normalized = normalizeKey(key);
    if (ACTUAL_SIDE_EFFECT_KEYS.includes(normalized) && value === true) result[normalized] = true;
  }
  return result;
}

function stableData(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stableData);
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableData(value[key])]));
}

export function safeErrorMessage(value) {
  return redactText(String(value || "command failed"))
    .replace(/(^|[\s("'=])(?:\/(?:Users|home|private\/var|var\/folders|tmp|opt|usr\/local)\/|[A-Za-z]:[\\/])[^\s"'`,;)]*/g, "$1[path]")
    .replace(/\s+/g, " ")
    .slice(0, 500);
}

export function contentDigest(value) {
  return createHash("sha256").update(JSON.stringify(stableData(value))).digest("hex");
}

export function createAgentResult({
  command,
  status = "ready",
  code,
  message,
  data = {},
  warnings = [],
  nextAction = null,
  sideEffects = {},
  retryable = status === "failed",
  cliVersion = PACKAGE_VERSION,
  contract = "command-result-v1",
} = {}) {
  if (typeof command !== "string" || !command) throw new TypeError("agent result command is required");
  if (!Object.prototype.hasOwnProperty.call(STATUS_CODES, status)) throw new TypeError(`Unsupported agent result status: ${String(status)}`);
  const result = {
    schema_version: 1,
    product: "zy-mail",
    command,
    cli_version: cliVersion,
    contract_version: contractVersion(contract),
    status,
    code: code || STATUS_CODES[status],
    message: message || STATUS_CODES[status],
    retryable: status === "sent_unverified" ? false : Boolean(retryable),
    side_effects: actualSideEffects(sideEffects),
    data: stableData(data) || {},
    warnings: Array.isArray(warnings) ? warnings : [warnings],
    next_action: nextAction || null,
  };
  assertContract("command-result-v1", result);
  return result;
}

export function writeAgentResult(result, { stdout = process.stdout, exitCode = null } = {}) {
  assertContract("command-result-v1", result);
  // Agent mode is machine-read: indentation is pure context cost for a parser
  // and buys nothing, so the envelope is emitted compact (ISS-048 C15).  The
  // human-facing `--json` output of each command keeps its indentation.
  stdout.write(`${JSON.stringify(result)}\n`);
  if (exitCode !== null) process.exitCode = exitCode;
  return result;
}

export function errorAgentResult({ command, error, status = "failed", sideEffects = {}, data = {}, warnings = [], nextAction = null } = {}) {
  const safeMessage = safeErrorMessage(error?.message || error);
  const errorCode = String(error?.code || "").match(/^[A-Z][A-Z0-9_]+$/)?.[0];
  return createAgentResult({
    command,
    status,
    code: errorCode || STATUS_CODES[status] || "COMMAND_FAILED",
    message: safeMessage,
    data,
    warnings,
    nextAction,
    sideEffects,
    retryable: status === "failed" ? Boolean(error?.retryable) : false,
  });
}

export { DEFAULT_SIDE_EFFECTS, PACKAGE_VERSION, SIDE_EFFECT_CLASSES };
