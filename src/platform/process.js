import { spawn, spawnSync } from "node:child_process";

import { childProcessOptions, safeSpawn, safeSpawnSync } from "../install/process.js";

export function processOptions(command, options = {}, platform = process.platform) {
  return childProcessOptions(command, options, platform);
}

function assertArgs(args) {
  if (!Array.isArray(args) || args.some((value) => typeof value !== "string")) {
    throw new TypeError("platform commands require an argument array of strings");
  }
}

/** Execute a command with an argument array without passing values through a shell. */
export function runPlatformCommand(command, args = [], {
  platform = process.platform,
  allowFailure = false,
  spawnImpl = spawnSync,
  ...options
} = {}) {
  if (typeof command !== "string" || !command) throw new TypeError("platform command is required");
  assertArgs(args);
  const result = safeSpawnSync(command, args, {
    encoding: "utf8",
    ...options,
    platform,
    spawnSyncImpl: spawnImpl,
  });
  const normalized = {
    ok: result?.status === 0,
    status: result?.status ?? null,
    stdout: result?.stdout || "",
    stderr: result?.stderr || "",
    error: result?.error?.message || null,
  };
  if (!normalized.ok && !allowFailure) return normalized;
  return normalized;
}

export function spawnPlatformCommand(command, args = [], options = {}, spawnImpl = spawn) {
  if (typeof command !== "string" || !command) throw new TypeError("platform command is required");
  assertArgs(args);
  return safeSpawn(command, args, { ...options, spawnImpl });
}

export { childProcessOptions };
