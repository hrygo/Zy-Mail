/**
 * Explicit runtime context resolution, isolated 0700 workspaces, managed
 * `zy-mail` CLI shims (ACP + headless readonly), sanitized child environment
 * construction, Windows `.cmd` safe quoting, and POSIX process-group cleanup
 * (03 §4.3, 06 §7.2).
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { AGENT_HANDOFF_CALLER } from "../../../../domain/agent-handoff/cli-command-policy.js";
import { WorkspaceError } from "../../../../domain/errors.js";
import { resolveProcessStoreHome } from "../../../../install/store-location.js";
import {
  FORBIDDEN_BARE_SHELLS,
  FORBIDDEN_BYPASS_FLAGS,
  PROCESS_KILL_GRACE_MS,
  SHIM_TMP_ROOT_NAME,
  WORKSPACE_TMP_ROOT_NAME,
} from "./constants.js";
import { resolveExtendedPathDirs } from "./registry.js";

const DEFAULT_CLI_ENTRY_PATH = resolve(
  fileURLToPath(new URL("../../../../../bin/zy-mail.js", import.meta.url)),
);

const SAFE_CWD_KEY_RE = /^[A-Za-z0-9_-]{4,128}$/;
const WINDOWS_EXEC_EXTENSIONS = new Set([".exe", ".cmd", ".bat"]);

const STRIPPED_EXACT_ENV_KEYS = new Set([
  "ZYMAIL_LOCAL_API_TOKEN",
  "ZYMAIL_SESSION_IMPORT_TOKEN",
  "NODE_OPTIONS",
  "ZYMAIL_AGENT_RUN_ID",
]);

/**
 * Resolve explicit runtime paths without touching module-frozen `paths.*`.
 */
export function resolveRuntimeContext({
  zymailHome = null,
  attachmentRoot = null,
  env = null,
  home = null,
  tmpRoot = tmpdir(),
  platform = process.platform,
} = {}) {
  const effectiveEnv = env ?? process.env;
  const resolvedHome = home || effectiveEnv?.HOME || effectiveEnv?.USERPROFILE || homedir();
  const resolvedZymailHome = zymailHome
    ? resolve(zymailHome)
    : resolveProcessStoreHome(effectiveEnv?.ZYMAIL_HOME ?? process.env.ZYMAIL_HOME);
  const resolvedAttachmentRoot = attachmentRoot
    ? resolve(attachmentRoot)
    : resolve(resolvedZymailHome, "data", "attachments");

  return {
    home: resolvedHome,
    zymailHome: resolvedZymailHome,
    attachmentRoot: resolvedAttachmentRoot,
    env: effectiveEnv,
    tmpRoot: resolve(tmpRoot),
    platform,
  };
}

/**
 * Check whether `targetPath` is inside `rootPath` (or equals `rootPath`).
 */
export function isPathInsideOrEqual(targetPath, rootPath, platform = process.platform) {
  if (!targetPath || !rootPath) return false;
  const normTarget = platform === "win32" ? resolve(targetPath).toLowerCase() : resolve(targetPath);
  const normRoot = platform === "win32" ? resolve(rootPath).toLowerCase() : resolve(rootPath);
  const rel = relative(normRoot, normTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Replace user home directory prefix with `~` for safe UI/log display.
 */
export function redactHomePath(text, home = homedir()) {
  if (typeof text !== "string" || !text) return "";
  if (!home || typeof home !== "string") return text;

  const variants = new Set();
  const normalizedHome = home.replace(/[\\/]+$/u, "");
  if (normalizedHome) {
    variants.add(normalizedHome);
    try {
      const realHome = realpathSync(normalizedHome).replace(/[\\/]+$/u, "");
      if (realHome) variants.add(realHome);
    } catch {
      // Ignore if home does not exist yet.
    }
  }

  let output = text;
  const sorted = [...variants].sort((a, b) => b.length - a.length);
  for (const prefix of sorted) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`${escaped}(?=$|[\\\\/\\s:'"\\)\\],;])`, "g");
    output = output.replace(re, "~");
  }
  return output;
}

/**
 * Re-validate an executable binary path immediately before spawn or during
 * `/connect` customBinaryPath validation (anti-TOCTOU, 03 §4.3 #5).
 */
export function validateExecutableBinaryPath(rawPath, {
  zymailHome = null,
  platform = process.platform,
  errorCode = "CUSTOM_BINARY_INVALID",
  errorStatus = 409,
} = {}) {
  const fail = (message) => {
    throw new WorkspaceError(errorCode, message, { status: errorStatus, retryable: false });
  };

  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    fail("Binary path must be a non-empty string");
  }

  const trimmed = rawPath.trim();
  const rawBase = basename(trimmed).toLowerCase();
  if (FORBIDDEN_BARE_SHELLS.has(rawBase)) {
    fail(`Bare system shell is not permitted as an agent binary: ${rawBase}`);
  }

  let realPath;
  let stat;
  try {
    realPath = realpathSync(trimmed);
    stat = statSync(realPath);
  } catch {
    fail("Binary path does not exist or cannot be resolved");
  }

  if (!stat.isFile()) {
    fail("Binary path must point to a regular file");
  }

  const realBase = basename(realPath).toLowerCase();
  if (FORBIDDEN_BARE_SHELLS.has(realBase)) {
    fail(`Bare system shell is not permitted as an agent binary: ${realBase}`);
  }

  if (platform === "win32") {
    const ext = extname(realPath).toLowerCase();
    if (!WINDOWS_EXEC_EXTENSIONS.has(ext)) {
      fail(`Windows binary must end with .exe, .cmd, or .bat: ${realBase}`);
    }
  } else {
    try {
      accessSync(realPath, fsConstants.X_OK);
    } catch {
      fail("Binary path is not executable");
    }
  }

  if (zymailHome) {
    let realZymailHome = resolve(zymailHome);
    try {
      realZymailHome = realpathSync(zymailHome);
    } catch {
      // Directory may not exist yet; fall back to resolved path.
    }
    if (isPathInsideOrEqual(realPath, realZymailHome, platform)) {
      fail("Agent binary path must not reside inside ZYMAIL_HOME");
    }
  }

  return { realPath, mtimeMs: stat.mtimeMs };
}

export function getWorkspaceTmpRoot(tmpRoot = tmpdir()) {
  return join(resolve(tmpRoot), WORKSPACE_TMP_ROOT_NAME);
}

/**
 * Create/ensure a per-session 0700 working directory outside ZYMAIL_HOME.
 */
export function ensureSessionWorkspace(sessionCwdKey, { tmpRoot = tmpdir(), platform = process.platform } = {}) {
  if (typeof sessionCwdKey !== "string" || !SAFE_CWD_KEY_RE.test(sessionCwdKey)) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid session_cwd_key format", { status: 400 });
  }
  const root = getWorkspaceTmpRoot(tmpRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const cwd = join(root, sessionCwdKey);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    try {
      chmodSync(root, 0o700);
      chmodSync(cwd, 0o700);
    } catch {
      // Best-effort mode enforcement.
    }
  }
  return cwd;
}

/**
 * Allocate an ephemeral 0700 workspace for `/connect` handshake probes,
 * destroyed unconditionally in `finally`.
 */
export function createProbeWorkspace({ tmpRoot = tmpdir(), platform = process.platform } = {}) {
  const key = `probe_${process.pid}_${randomBytes(8).toString("hex")}`;
  const cwd = ensureSessionWorkspace(key, { tmpRoot, platform });
  return {
    key,
    cwd,
    cleanup() {
      try {
        rmSync(cwd, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    },
  };
}

export function removeSessionWorkspace(sessionCwdKey, { tmpRoot = tmpdir() } = {}) {
  if (typeof sessionCwdKey !== "string" || !SAFE_CWD_KEY_RE.test(sessionCwdKey)) return false;
  const target = join(getWorkspaceTmpRoot(tmpRoot), sessionCwdKey);
  try {
    rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove orphan session workspace directories under `<tmpRoot>/zymail-agent-ws/`
 * that no longer correspond to any `agent_runs.session_cwd_key`.
 */
export function cleanupOrphanWorkspaces(activeCwdKeys, { tmpRoot = tmpdir() } = {}) {
  const root = getWorkspaceTmpRoot(tmpRoot);
  if (!existsSync(root)) return { removed: [] };
  const keepSet = activeCwdKeys instanceof Set ? activeCwdKeys : new Set(activeCwdKeys || []);
  const removed = [];

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (keepSet.has(entry.name)) continue;
    // Leave live probe directories owned by running processes alone.
    const probeMatch = /^probe_(\d+)_[0-9a-f]+$/u.exec(entry.name);
    if (probeMatch) {
      const pid = Number(probeMatch[1]);
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          continue;
        } catch (err) {
          if (err?.code !== "ESRCH") continue;
        }
      }
    }
    const target = join(root, entry.name);
    try {
      rmSync(target, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // Best-effort cleanup.
    }
  }
  return { removed };
}

/**
 * Build a managed `zy-mail` shim directory placed first on agent child `PATH`.
 *
 * - `acp`: forwards straight to `nodePath` + `bin/zy-mail.js`.
 * - `headless`: enforces pure argv (rejects shell metacharacters) and forces
 *   `ZYMAIL_CALLER=desktop-agent-handoff` and `ZYMAIL_AGENT_TRANSPORT=headless`.
 */
export function ensureManagedCliShimDir({
  transport = "acp",
  nodePath = process.execPath,
  cliEntryPath = DEFAULT_CLI_ENTRY_PATH,
  platform = process.platform,
  tmpRoot = tmpdir(),
} = {}) {
  const resolvedEntry = resolve(cliEntryPath);
  if (!existsSync(resolvedEntry)) {
    throw new WorkspaceError("CLI_WRAPPER_NOT_READY", "Embedded zy-mail CLI entry is missing", {
      status: 409,
      retryable: false,
    });
  }

  const keyHash = createHash("sha256")
    .update(JSON.stringify({ transport, nodePath: resolve(nodePath), cliEntryPath: resolvedEntry, platform }))
    .digest("hex")
    .slice(0, 16);

  const shimRoot = join(resolve(tmpRoot), SHIM_TMP_ROOT_NAME);
  const shimDir = join(shimRoot, `${transport}-${keyHash}`);
  mkdirSync(shimDir, { recursive: true, mode: 0o700 });

  const resolvedNode = resolve(nodePath);

  if (transport === "headless") {
    const guardScriptPath = join(shimDir, "zy-mail-readonly-shim.mjs");
    const guardSource = [
      `import { spawnSync } from "node:child_process";`,
      `const METACHAR_RE = /[\\0\\r\\n;&|\`<>]|\\$\\(|\\$\\{|%[^%\\s]+%/;`,
      `const args = process.argv.slice(2);`,
      `for (const token of args) {`,
      `  if (METACHAR_RE.test(token)) {`,
      `    process.stderr.write("HEADLESS_READONLY_VIOLATION: shell metacharacter rejected by readonly shim\\n");`,
      `    process.exit(126);`,
      `  }`,
      `}`,
      `const env = { ...process.env, ZYMAIL_CALLER: ${JSON.stringify(AGENT_HANDOFF_CALLER)}, ZYMAIL_AGENT_TRANSPORT: "headless" };`,
      `const res = spawnSync(${JSON.stringify(resolvedNode)}, ["--disable-warning=ExperimentalWarning", ${JSON.stringify(resolvedEntry)}, ...args], { env, stdio: "inherit", windowsHide: true });`,
      `if (res.error) { process.stderr.write(String(res.error.message || res.error) + "\\n"); process.exit(1); }`,
      `process.exit(res.status ?? 1);`,
      ``,
    ].join("\n");
    writeFileSync(guardScriptPath, guardSource, { encoding: "utf8", mode: 0o700 });

    if (platform === "win32") {
      const shimPath = join(shimDir, "zy-mail.cmd");
      const cmdBody = `@echo off\r\n"${resolvedNode}" --disable-warning=ExperimentalWarning "${guardScriptPath}" %*\r\n`;
      writeFileSync(shimPath, cmdBody, "utf8");
      return { shimDir, shimPath, cliEntryPath: resolvedEntry };
    }

    const shimPath = join(shimDir, "zy-mail");
    const shBody = [
      "#!/bin/sh",
      `exec ${shellSingleQuote(resolvedNode)} --disable-warning=ExperimentalWarning ${shellSingleQuote(guardScriptPath)} "$@"`,
      "",
    ].join("\n");
    writeFileSync(shimPath, shBody, { encoding: "utf8", mode: 0o755 });
    chmodSync(shimPath, 0o755);
    return { shimDir, shimPath, cliEntryPath: resolvedEntry };
  }

  if (platform === "win32") {
    const shimPath = join(shimDir, "zy-mail.cmd");
    const cmdBody = `@echo off\r\n"${resolvedNode}" --disable-warning=ExperimentalWarning "${resolvedEntry}" %*\r\n`;
    writeFileSync(shimPath, cmdBody, "utf8");
    return { shimDir, shimPath, cliEntryPath: resolvedEntry };
  }

  const shimPath = join(shimDir, "zy-mail");
  const shBody = [
    "#!/bin/sh",
    `exec ${shellSingleQuote(resolvedNode)} --disable-warning=ExperimentalWarning ${shellSingleQuote(resolvedEntry)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(shimPath, shBody, { encoding: "utf8", mode: 0o755 });
  chmodSync(shimPath, 0o755);
  return { shimDir, shimPath, cliEntryPath: resolvedEntry };
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Construct a sanitized child environment for Agent subprocesses (03 §4.3).
 *
 * Strips Sidecar auth tokens, Coremail secrets, and NODE_OPTIONS; injects
 * `ZYMAIL_HOME`, `ZYMAIL_CALLER`, `ZYMAIL_AGENT_TRANSPORT`, optional
 * `ZYMAIL_AGENT_RUN_ID` (runs only, never probes), and prepends the managed
 * shim dir + extended GUI PATH directories.
 */
export function buildAgentChildEnv({
  baseEnv = process.env,
  zymailHome,
  transport = "acp",
  runId = null,
  shimDir = null,
  home = null,
  platform = process.platform,
} = {}) {
  const result = {};
  const source = baseEnv ?? {};
  let pathKey = "PATH";

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (STRIPPED_EXACT_ENV_KEYS.has(upper) || upper.startsWith("COREMAIL_")) {
      continue;
    }
    if (platform === "win32" && upper === "PATH") {
      pathKey = key;
    }
    result[key] = value;
  }

  const resolvedHome = home || result.HOME || result.USERPROFILE || homedir();
  const existingPath = String(result[pathKey] ?? result.PATH ?? "");
  const existingParts = existingPath ? existingPath.split(delimiter).filter(Boolean) : [];
  const extendedDirs = resolveExtendedPathDirs({ home: resolvedHome, env: result, platform });

  const combinedPath = [];
  const seen = new Set();
  for (const dir of [shimDir, ...existingParts, ...extendedDirs]) {
    if (!dir) continue;
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    combinedPath.push(dir);
  }

  result[pathKey] = combinedPath.join(delimiter);
  if (pathKey !== "PATH") {
    delete result.PATH;
  }

  result.ZYMAIL_HOME = zymailHome;
  result.ZYMAIL_CALLER = AGENT_HANDOFF_CALLER;
  result.ZYMAIL_AGENT_TRANSPORT = transport;
  if (runId) {
    result.ZYMAIL_AGENT_RUN_ID = runId;
  } else {
    delete result.ZYMAIL_AGENT_RUN_ID;
  }

  return result;
}

/**
 * Safely quote a Windows `.cmd`/`.bat` command invocation for
 * `cmd.exe /d /s /c` with `windowsVerbatimArguments: true` (CVE-2024-27980).
 */
export function quoteWindowsCmdInvocation(binary, args = []) {
  const tokens = [binary, ...(Array.isArray(args) ? args : [])];
  for (const token of tokens) {
    if (typeof token !== "string") {
      throw new TypeError("Windows command arguments must be strings");
    }
    if (/[\0\r\n]/.test(token)) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", "Control character rejected in Windows command argument", {
        status: 400,
      });
    }
  }

  const escapeToken = (token) => {
    // Double any internal quotes and escape `%` / `!` / `^` / `&` / `|` / `<` / `>`
    // so cmd.exe cannot expand env vars or break out of quoting.
    const escaped = token
      .replace(/\^/g, "^^")
      .replace(/"/g, "\"\"")
      .replace(/%/g, "%%")
      .replace(/!/g, "^!")
      .replace(/[&|<>]/g, (ch) => `^${ch}`);
    return `"${escaped}"`;
  };

  return `"${tokens.map(escapeToken).join(" ")}"`;
}

/**
 * Attempt to resolve an npm-generated `.cmd` shim on Windows to its underlying
 * sibling Node entrypoint so we can spawn `node.exe` directly without `cmd.exe`.
 */
export function resolveWindowsNodeScriptTarget(cmdPath) {
  if (typeof cmdPath !== "string" || !/\.(?:cmd|bat)$/iu.test(cmdPath)) return null;
  try {
    const content = readFileSync(cmdPath, "utf8");
    const match = /"%dp0%\\([^"\r\n]+\.(?:js|mjs|cjs))"/iu.exec(content);
    if (!match) return null;
    const candidate = resolve(dirname(cmdPath), match[1]);
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  } catch {
    // Fall back to cmd.exe quoting.
  }
  return null;
}

function assertNoForbiddenBypassFlags(args) {
  if (!Array.isArray(args)) return;
  for (const arg of args) {
    if (typeof arg !== "string") continue;
    for (const forbidden of FORBIDDEN_BYPASS_FLAGS) {
      if (arg === forbidden || arg.startsWith(`${forbidden}=`)) {
        throw new WorkspaceError("INVALID_AGENT_REQUEST", `Forbidden agent bypass flag rejected: ${forbidden}`, {
          status: 400,
        });
      }
    }
  }
}

/**
 * Spawn an agent subprocess with anti-TOCTOU binary re-validation, POSIX
 * detached process-group isolation, and Windows `.cmd` safe invocation.
 */
export function spawnAgentProcess(binary, args = [], {
  cwd,
  env,
  platform = process.platform,
  zymailHome = null,
  nodePath = process.execPath,
} = {}) {
  assertNoForbiddenBypassFlags(args);
  const { realPath } = validateExecutableBinaryPath(binary, { zymailHome, platform });
  const safeArgs = Array.isArray(args) ? [...args] : [];

  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(realPath)) {
    const nodeEntry = resolveWindowsNodeScriptTarget(realPath);
    if (nodeEntry) {
      return spawn(nodePath, [nodeEntry, ...safeArgs], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    }
    const comSpec = env?.ComSpec || process.env.ComSpec || "cmd.exe";
    const invocation = quoteWindowsCmdInvocation(realPath, safeArgs);
    return spawn(comSpec, ["/d", "/s", "/c", invocation], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  }

  return spawn(realPath, safeArgs, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: platform !== "win32",
    windowsHide: true,
  });
}

function hasExited(child) {
  return !child || child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child, timeoutMs) {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolvePromise(exited);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(hasExited(child)), Math.max(0, timeoutMs));
    timer.unref?.();
    child.once("exit", onExit);
    child.once("close", onExit);
  });
}

function sendPosixGroupSignal(child, signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
    return;
  } catch (err) {
    if (err?.code !== "ESRCH") {
      try {
        child.kill(signal);
      } catch {
        // Ignore already-dead process.
      }
      return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Gracefully terminate an agent subprocess tree (SIGTERM -> SIGKILL on POSIX;
 * stdin close -> taskkill /T /F on Windows).
 */
export async function terminateProcessTree(child, {
  graceMs = PROCESS_KILL_GRACE_MS,
  platform = process.platform,
} = {}) {
  if (!child || hasExited(child)) return;

  try {
    child.stdin?.end?.();
  } catch {
    // Ignore already closed stdin.
  }

  if (platform === "win32") {
    const exitedNaturally = await waitForExit(child, graceMs);
    if (exitedNaturally || hasExited(child)) return;
    if (child.pid) {
      await new Promise((resolveKill) => {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.once("error", () => resolveKill());
        killer.once("close", () => resolveKill());
      });
    }
    await waitForExit(child, 1000);
    return;
  }

  sendPosixGroupSignal(child, "SIGTERM");
  const exitedGracefully = await waitForExit(child, graceMs);
  if (exitedGracefully || hasExited(child)) return;

  sendPosixGroupSignal(child, "SIGKILL");
  await waitForExit(child, 1000);
}
