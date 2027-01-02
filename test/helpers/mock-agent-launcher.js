import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WINDOWS_UNSAFE_VALUE_RE = /[\0\r\n"]/;

function posixSingleQuote(value) {
  return `'${String(value).replace(/'/gu, "'\"'\"'")}'`;
}

function assertValidEnvKey(key) {
  if (typeof key !== "string" || !ENV_KEY_RE.test(key)) {
    throw new RangeError(`Invalid environment variable key: ${String(key)}`);
  }
}

function assertSafeWindowsToken(value, label) {
  const str = String(value);
  if (WINDOWS_UNSAFE_VALUE_RE.test(str)) {
    throw new RangeError(`Unsafe character rejected in Windows ${label}`);
  }
  return str;
}

function windowsDoubleQuote(value) {
  const str = assertSafeWindowsToken(value, "command argument");
  const escaped = str.replace(/%/gu, "%%").replace(/(\\+)$/u, "$1$1");
  return `"${escaped}"`;
}

function windowsSetValue(value) {
  const str = assertSafeWindowsToken(value, "environment value");
  return str.replace(/%/gu, "%%");
}

/**
 * Write a cross-platform mock agent CLI launcher invoking Node on `scriptPath`.
 *
 * - On Windows (`win32`): writes `<baseName>.cmd` using `@echo off`, optional
 *   `set "K=V"` env assignments, and `"<execPath>" "<scriptPath>" <args> %*`.
 * - On POSIX: writes `<baseName>` using `#!/bin/sh`, optional single-quoted
 *   `export K='V'`, `exec '<execPath>' '<scriptPath>' <args> "$@"`, and `chmodSync(mode)`.
 */
export function writeMockAgentLauncher(
  dir,
  baseName,
  {
    scriptPath,
    extraArgs = [],
    env = {},
    mode = 0o755,
    platform = process.platform,
    execPath = process.execPath,
  } = {},
) {
  if (!dir || typeof dir !== "string") {
    throw new TypeError("writeMockAgentLauncher requires a target directory");
  }
  if (!baseName || typeof baseName !== "string") {
    throw new TypeError("writeMockAgentLauncher requires a launcher baseName");
  }
  if (!scriptPath || typeof scriptPath !== "string") {
    throw new TypeError("writeMockAgentLauncher requires a scriptPath");
  }

  mkdirSync(dir, { recursive: true });
  const envEntries = Object.entries(env || {}).filter(
    ([, val]) => val !== undefined && val !== null,
  );
  for (const [key] of envEntries) {
    assertValidEnvKey(key);
  }
  const argsList = Array.isArray(extraArgs) ? extraArgs : [];

  if (platform === "win32") {
    const fileName = baseName.toLowerCase().endsWith(".cmd") ? baseName : `${baseName}.cmd`;
    const launcherPath = join(dir, fileName);
    const lines = [
      "@echo off",
      "setlocal EnableExtensions DisableDelayedExpansion",
    ];
    for (const [key, val] of envEntries) {
      lines.push(`set "${key}=${windowsSetValue(val)}"`);
    }
    lines.push('set "ERRORLEVEL="');
    const cmdTokens = [execPath, scriptPath, ...argsList].map(windowsDoubleQuote);
    lines.push(`${cmdTokens.join(" ")} %*`);
    lines.push("exit /b %ERRORLEVEL%");
    writeFileSync(launcherPath, `${lines.join("\r\n")}\r\n`, "utf8");
    return launcherPath;
  }

  const launcherPath = join(dir, baseName);
  const lines = ["#!/bin/sh"];
  for (const [key, val] of envEntries) {
    lines.push(`export ${key}=${posixSingleQuote(val)}`);
  }
  const cmdTokens = [execPath, scriptPath, ...argsList].map(posixSingleQuote);
  lines.push(`exec ${cmdTokens.join(" ")} "$@"`);
  writeFileSync(launcherPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode });
  chmodSync(launcherPath, mode);
  return launcherPath;
}

/**
 * Write a cross-platform mock launcher backed by an inline Node ESM script.
 * Storing the script in a sibling `.mjs` file avoids Windows/POSIX shell
 * quoting fragility while keeping PATH lookup clean.
 */
export function writeMockNodeInlineLauncher(
  dir,
  baseName,
  jsSource,
  {
    extraArgs = [],
    env = {},
    mode = 0o755,
    platform = process.platform,
    execPath = process.execPath,
  } = {},
) {
  if (typeof jsSource !== "string") {
    throw new TypeError("writeMockNodeInlineLauncher requires jsSource string");
  }
  mkdirSync(dir, { recursive: true });
  const sanitizedBase = String(baseName).replace(/\.cmd$/iu, "");
  const scriptPath = join(dir, `.${sanitizedBase}.mock.mjs`);
  writeFileSync(scriptPath, jsSource, "utf8");
  return writeMockAgentLauncher(dir, baseName, {
    scriptPath,
    extraArgs,
    env,
    mode,
    platform,
    execPath,
  });
}
