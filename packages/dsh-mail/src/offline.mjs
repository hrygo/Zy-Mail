/**
 * Locate the optional, locally built offline runtime bundle.
 *
 * The bundle is a build artifact, never a hard requirement: a plugin built
 * without the optional local offline runtime bundle keeps the existing
 * registry-backed prepare path
 * byte-for-byte. Only a file at the exact version-locked name inside this
 * package is trusted; no environment variable, config value or user-supplied
 * path can widen the search.
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/**
 * @returns absolute bundle path, or null when no offline bundle was embedded.
 */
export function offlinePackagePath({
  packageDirectory,
  version,
  fileExists = existsSync,
  fileStat = statSync,
} = {}) {
  if (typeof packageDirectory !== "string" || !isAbsolute(packageDirectory)) return null;
  if (!VERSION_PATTERN.test(String(version || ""))) return null;
  const path = join(packageDirectory, "offline", `zymail-${version}-offline.tgz`);
  try {
    if (!fileExists(path) || !fileStat(path).isFile()) return null;
  } catch {
    return null;
  }
  return path;
}
