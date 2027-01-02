/**
 * CLI adapter shared context — parsed argv, palette, package root and
 * path-value helpers. The CLI is one process-wide invocation, so argv is
 * parsed once when the adapter graph loads (same semantics as the old
 * monolithic bin/zy-mail.js). Command modules import these read-only values.
 */
import { resolve, dirname, isAbsolute, sep } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { isAgentHandoffCaller } from "../../domain/agent-handoff/cli-command-policy.js";
import { isRegisteredDraftAttachmentReference } from "../../operations/draft-attachment-reference.js";

function joinRawPreservingTraversal(baseDir, targetPath) {
  if (isAbsolute(targetPath)) return targetPath;
  if (baseDir.endsWith("/") || baseDir.endsWith("\\")) return `${baseDir}${targetPath}`;
  return `${baseDir}${sep}${targetPath}`;
}

function canonicalPath(value) {
  try { return realpathSync(value); } catch { return value; }
}

// Keep the package root anchored to the CLI entry point: a caller may copy
// bin/zy-mail.js into a sandbox with a different scripts/ tree (tests do) and
// symlink src/. Before P3-03 the monolithic bin computed this itself.
// Canonicalize it: Node resolves import.meta.url through symlinks while
// process.argv[1] keeps the installed current/... path. A non-canonical root
// makes every spawned script path miss its main-module guard.
const ENTRY_ROOT = process.argv[1] && /[\\/]bin[\\/]zy-mail\.js$/u.test(process.argv[1])
  ? canonicalPath(resolve(dirname(process.argv[1]), ".."))
  : null;
export const PKG_ROOT = ENTRY_ROOT ?? canonicalPath(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));

// Options whose value is a filesystem path supplied by the caller.
const PATH_VALUE_OPTIONS = new Set([
  "--input", "--attach", "--backup", "--rollback", "--output", "--output-dir", "--card", "--briefing",
  "--handoff", "--state", "--analysis", "--file",
]);

// Agent scripts run with PKG_ROOT as their working directory, so a path the
// caller typed relative to their own shell would resolve against the package
// root. Resolve those values against the caller's working directory first, so
// relative and absolute paths behave identically in both dispatch modes.
export function resolveCallerPaths(args, commandName) {
  const resolved = [];
  const acceptsAttachmentReferences = commandName === "draft" && args[0] === "prepare-template";
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    const equals = typeof value === "string" ? value.indexOf("=") : -1;
    const optionName = equals < 0 ? value : value.slice(0, equals);
    const inline = equals >= 0 && PATH_VALUE_OPTIONS.has(optionName);
    if (!PATH_VALUE_OPTIONS.has(optionName) || (!inline && index + 1 >= args.length)) {
      resolved.push(value);
      continue;
    }
    const target = inline ? value.slice(equals + 1) : args[++index];
    if (typeof target !== "string") {
      resolved.push(value, target);
      continue;
    }
    // `--attach` accepts a comma-separated list; every other path option is a
    // single value that may legitimately contain a comma.
    const parts = optionName === "--attach" ? target.split(",") : [target];
    const pathValue = parts.map((item) => {
      const trimmed = item.trim();
      if (acceptsAttachmentReferences && optionName === "--attach"
        && isRegisteredDraftAttachmentReference(trimmed)) return trimmed;
      // A lone `-` is the stdin convention, not a relative filename; turning
      // it into `<cwd>/-` makes the read fail with a path-shaped error.
      if (trimmed === "" || trimmed === "-" || isAbsolute(trimmed)) return item;
      return isAgentHandoffCaller()
        ? joinRawPreservingTraversal(process.cwd(), trimmed)
        : resolve(process.cwd(), trimmed);
    }).join(",");
    if (inline) resolved.push(`${optionName}=${pathValue}`);
    else resolved.push(value, pathValue);
  }
  return resolved;
}

export const SCRIPTS = resolve(PKG_ROOT, "scripts/pipeline");
export const PKG_VERSION = JSON.parse(readFileSync(resolve(PKG_ROOT, "package.json"), "utf8")).version;

export const rawArgv = process.argv.slice(2);
export const agentJson = rawArgv.includes("--agent-json");
export const argv = rawArgv.filter((value) => value !== "--agent-json");
export const cmd = argv[0] || "help";
export const args = argv.slice(1);

export const C = {
  bold: (s) => `\x1b[1m${s}\x1b[22m`,
  dim: (s) => `\x1b[2m${s}\x1b[22m`,
  cyan: (s) => `\x1b[36m${s}\x1b[39m`,
  green: (s) => `\x1b[32m${s}\x1b[39m`,
  yellow: (s) => `\x1b[33m${s}\x1b[39m`,
  red: (s) => `\x1b[31m${s}\x1b[39m`,
  gray: (s) => `\x1b[90m${s}\x1b[39m`,
};

// Colour is a human affordance. An Agent parsing stdout must never receive
// escape sequences, and CLIG says to honour NO_COLOR regardless of TTY.
const colorEnabled = !process.env.NO_COLOR
  && process.env.TERM !== "dumb"
  && process.stdout.isTTY === true;
for (const key of Object.keys(C)) {
  const paint = C[key];
  C[key] = (value) => (colorEnabled ? paint(value) : String(value));
}

export const GROUPS = [
  { key: "pipeline", label: "Pipeline", icon: "▶" },
  { key: "session", label: "Session", icon: "⚡" },
  { key: "data", label: "Data", icon: "≡" },
  { key: "install", label: "Install", icon: "⤓" },
];

export async function readStdin() {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > 64 * 1024) throw new Error("configuration input is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
