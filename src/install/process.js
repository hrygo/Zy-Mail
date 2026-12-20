import { execFileSync, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, posix, win32 } from "node:path";

import { parseWindowsCliWrapper } from "./wrapper.js";

const WINDOWS_COMMAND_SHIM = /\.(?:cmd|bat)$/i;
const WINDOWS_NODE_SHIM = /\.cmd$/i;
const MAX_SHIM_BYTES = 64 * 1024;
const NODE_DISTRIBUTION_NPM_SHIMS = Object.freeze({
  "npm.cmd": Object.freeze({ cliVariable: "NPM_CLI_JS", relativeEntry: "node_modules\\npm\\bin\\npm-cli.js" }),
  "npx.cmd": Object.freeze({ cliVariable: "NPX_CLI_JS", relativeEntry: "node_modules\\npm\\bin\\npx-cli.js" }),
});

/** Prefer a PATH alias that currently resolves to the Node running installer. */
export function preferredDshNodePath({ nodePath = process.execPath, env = process.env,
  platform = process.platform, realpathImpl = realpathSync, accessImpl = accessSync } = {}) {
  const api = platform === "win32" ? win32 : posix;
  const normalize = value => platform === "win32" ? api.normalize(value).toLowerCase() : api.normalize(value);
  let selected;
  try { selected = normalize(realpathImpl(nodePath)); } catch { return nodePath; }
  const value = platform === "win32" ? env?.Path ?? env?.PATH ?? "" : env?.PATH ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  const name = platform === "win32" ? "node.exe" : "node";
  for (const entry of String(value).split(delimiter)) {
    const directory = platform === "win32" ? entry.trim().replace(/^"|"$/gu, "") : entry;
    if (!api.isAbsolute(directory)) continue;
    const candidate = api.join(directory, name);
    if (normalize(candidate) === normalize(nodePath)) continue;
    try {
      accessImpl(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
      if (normalize(realpathImpl(candidate)) === selected) return candidate;
    } catch { /* Keep looking for an alias of the selected Node. */ }
  }
  return nodePath;
}

/** Prefix a child PATH with the directory of the Node executable that runs the CLI. */
export function childEnvWithNodePath({ nodePath = process.execPath, env = process.env, platform = process.platform } = {}) {
  const delimiter = platform === "win32" ? ";" : ":";
  const nodeDir = dirname(nodePath);
  const current = env?.PATH ?? env?.Path ?? "";
  return { ...env, PATH: [nodeDir, current].filter(Boolean).join(delimiter) };
}

function processError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function assertCommand(command, args) {
  if (typeof command !== "string" || !command) throw new TypeError("child process command is required");
  if (!Array.isArray(args) || args.some((value) => typeof value !== "string")) {
    throw new TypeError("child process arguments must be an array of strings");
  }
}

function resolveWindowsCommandPath(command, { env, existsImpl }) {
  if (win32.isAbsolute(command) || /[\\/]/.test(command)) return win32.normalize(command);
  const pathValue = String(env?.Path || env?.PATH || "");
  for (const rawDirectory of pathValue.split(";").filter(Boolean)) {
    const directory = rawDirectory.replace(/^"|"$/g, "");
    const candidate = win32.join(directory, command);
    if (existsImpl(candidate)) return candidate;
  }
  return command;
}

function assertNodeEntry(entryPath, existsImpl) {
  if (!/\.(?:cjs|mjs|js)$/i.test(entryPath)) {
    throw processError("WINDOWS_COMMAND_SHIM_UNSUPPORTED", "the shim target is not a Node.js entrypoint");
  }
  if (!existsImpl(entryPath)) {
    throw processError("WINDOWS_COMMAND_SHIM_TARGET_MISSING", `the shim target does not exist: ${entryPath}`);
  }
}

function resolveNodeDistributionNpmShim(shimPath, contents, args, { nodePath, existsImpl }) {
  const shimName = win32.basename(shimPath).toLowerCase();
  const spec = NODE_DISTRIBUTION_NPM_SHIMS[shimName];
  if (!spec) return null;

  const lines = contents
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const normalizedLines = new Set(lines.map((line) => line.toLowerCase()));
  const header = ":: created by npm, please don't edit manually.";
  const nodeAssignment = 'set "node_exe=%~dp0\\node.exe"';
  const cliAssignment = `set "${spec.cliVariable.toLowerCase()}=%~dp0\\${spec.relativeEntry.toLowerCase()}"`;
  const finalInvocation = `"%node_exe%" "%${spec.cliVariable.toLowerCase()}%" %*`;
  if (
    lines[0]?.toLowerCase() !== header
    || lines[1]?.toLowerCase() !== "@echo off"
    || !normalizedLines.has("setlocal")
    || !normalizedLines.has(nodeAssignment)
    || !normalizedLines.has(cliAssignment)
    || lines.at(-1)?.toLowerCase() !== finalInvocation
  ) {
    return null;
  }

  const entryPath = win32.resolve(win32.dirname(shimPath), spec.relativeEntry);
  assertNodeEntry(entryPath, existsImpl);
  const bundledNode = win32.join(win32.dirname(shimPath), "node.exe");
  return {
    command: existsImpl(bundledNode) ? bundledNode : nodePath,
    args: [entryPath, ...args],
    shim_path: shimPath,
  };
}

/**
 * Convert a trusted npm cmd-shim (or Zy-Mail's own cmd wrapper) into a direct
 * Node invocation. Arguments never pass through cmd.exe, so shell
 * metacharacters remain literal values.
 */
export function resolveCommandInvocation(command, args = [], {
  platform = process.platform,
  nodePath = process.execPath,
  env = process.env,
  readFileImpl = readFileSync,
  existsImpl = existsSync,
} = {}) {
  assertCommand(command, args);
  if (platform !== "win32" || !WINDOWS_COMMAND_SHIM.test(command)) return { command, args: [...args] };
  if (!WINDOWS_NODE_SHIM.test(command)) {
    throw processError("WINDOWS_COMMAND_SHIM_UNSUPPORTED", "batch files are not accepted; use a native executable or npm .cmd shim");
  }

  const shimPath = resolveWindowsCommandPath(command, { env, existsImpl });
  let contents;
  try {
    contents = String(readFileImpl(shimPath, "utf8")).replace(/^\uFEFF/, "");
  } catch (error) {
    throw processError("WINDOWS_COMMAND_SHIM_UNREADABLE", error?.message || `cannot read ${shimPath}`);
  }
  if (Buffer.byteLength(contents, "utf8") > MAX_SHIM_BYTES) {
    throw processError("WINDOWS_COMMAND_SHIM_UNSUPPORTED", "the command shim is unexpectedly large");
  }

  const nodeDistributionNpmShim = resolveNodeDistributionNpmShim(shimPath, contents, args, { nodePath, existsImpl });
  if (nodeDistributionNpmShim) return nodeDistributionNpmShim;

  const npmShim = contents.match(/"%(?:~dp0|dp0%)\\([^"\r\n]+?)"\s+%\*/i);
  if (npmShim) {
    const entryPath = win32.resolve(win32.dirname(shimPath), npmShim[1]);
    assertNodeEntry(entryPath, existsImpl);
    const bundledNode = win32.join(win32.dirname(shimPath), "node.exe");
    return {
      command: existsImpl(bundledNode) ? bundledNode : nodePath,
      args: [entryPath, ...args],
      shim_path: shimPath,
    };
  }

  const zymailShim = parseWindowsCliWrapper(contents);
  if (zymailShim) {
    const { nodePath: recordedNode, entryPath, nodeFlag } = zymailShim;
    assertNodeEntry(entryPath, existsImpl);
    const command = win32.isAbsolute(recordedNode) && existsImpl(recordedNode) ? recordedNode : nodePath;
    const nodeArgs = nodeFlag ? [nodeFlag, entryPath, ...args] : [entryPath, ...args];
    return { command, args: nodeArgs, shim_path: shimPath };
  }

  throw processError("WINDOWS_COMMAND_SHIM_UNSUPPORTED", `unrecognized command shim: ${shimPath}`);
}

/** Child options are allowed only after a Windows shim has been resolved. */
export function childProcessOptions(command, options = {}, platform = process.platform) {
  if (platform === "win32" && WINDOWS_COMMAND_SHIM.test(String(command))) {
    throw processError("WINDOWS_COMMAND_SHIM_UNSUPPORTED", "resolve the command shim before spawning it");
  }
  if (options.shell === true) {
    throw processError("CHILD_PROCESS_SHELL_FORBIDDEN", "shell execution is not allowed for argument-array commands");
  }
  const { windowsVerbatimArguments: _windowsVerbatimArguments, ...safeOptions } = options;
  return safeOptions;
}

function invocationOptions(options) {
  const {
    platform = process.platform,
    nodePath = process.execPath,
    readFileImpl = readFileSync,
    existsImpl = existsSync,
    execFileSyncImpl = execFileSync,
    spawnSyncImpl = spawnSync,
    spawnImpl = spawn,
    ...childOptions
  } = options;
  return {
    platform,
    nodePath,
    readFileImpl,
    existsImpl,
    execFileSyncImpl,
    spawnSyncImpl,
    spawnImpl,
    childOptions,
  };
}

export function safeExecFileSync(command, args = [], options = {}) {
  const config = invocationOptions(options);
  const invocation = resolveCommandInvocation(command, args, {
    platform: config.platform,
    nodePath: config.nodePath,
    env: config.childOptions.env || process.env,
    readFileImpl: config.readFileImpl,
    existsImpl: config.existsImpl,
  });
  return config.execFileSyncImpl(
    invocation.command,
    invocation.args,
    childProcessOptions(invocation.command, config.childOptions, config.platform),
  );
}

export function safeSpawnSync(command, args = [], options = {}) {
  const config = invocationOptions(options);
  const invocation = resolveCommandInvocation(command, args, {
    platform: config.platform,
    nodePath: config.nodePath,
    env: config.childOptions.env || process.env,
    readFileImpl: config.readFileImpl,
    existsImpl: config.existsImpl,
  });
  return config.spawnSyncImpl(
    invocation.command,
    invocation.args,
    childProcessOptions(invocation.command, config.childOptions, config.platform),
  );
}

export function safeSpawn(command, args = [], options = {}) {
  const config = invocationOptions(options);
  const invocation = resolveCommandInvocation(command, args, {
    platform: config.platform,
    nodePath: config.nodePath,
    env: config.childOptions.env || process.env,
    readFileImpl: config.readFileImpl,
    existsImpl: config.existsImpl,
  });
  return config.spawnImpl(
    invocation.command,
    invocation.args,
    childProcessOptions(invocation.command, config.childOptions, config.platform),
  );
}

/**
 * Recovery prompts point at the GitHub Release native installers. The legacy
 * script installers (install.sh / setup.ps1) were retired with the standalone
 * service line; there is no script command to re-run.
 */
export const NATIVE_INSTALLER_URL = "https://github.com/hrygo/Zy-Mail/releases/latest";

export function installerCommand() {
  return NATIVE_INSTALLER_URL;
}

export function installerResumeCommand() {
  return NATIVE_INSTALLER_URL;
}
