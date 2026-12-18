import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

export const DEFAULT_TEST_DIRECTORIES = new Map([
  ["test", ".test.js"],
  ["packages/dsh-mail/test", ".test.mjs"],
]);

function normalizeDirectoryMap(testDirectories) {
  const normalized = new Map();
  for (const [dir, suffix] of testDirectories) {
    const cleanDir = String(dir).replaceAll("\\", "/").replace(/\/+$/u, "");
    if (cleanDir) normalized.set(cleanDir, suffix);
  }
  return normalized;
}

function isRegularFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Discover top-level test files in `testDirectories`.
 * Uses git index/worktree listing when `rootDir` is a git repo or worktree so
 * `.gitignore` exclusions stay honored even when zero files match, and falls
 * back to direct directory scanning for extracted non-git source tarballs.
 */
export function discoverTestFiles(
  rootDir,
  { testDirectories = DEFAULT_TEST_DIRECTORIES, includeUntracked = true } = {},
) {
  const normalizedDirs = normalizeDirectoryMap(testDirectories);
  if (normalizedDirs.size === 0) return [];

  if (existsSync(resolve(rootDir, ".git"))) {
    try {
      const gitArgs = includeUntracked
        ? ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"]
        : ["ls-tree", "-z", "--name-only", "HEAD", "--"];
      const output = execFileSync("git", [
        ...gitArgs,
        ...[...normalizedDirs.keys()].map((directory) => `${directory}/`),
      ], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const discovered = output
        .split("\0")
        .filter((name) => {
          if (!name) return false;
          const slash = name.lastIndexOf("/");
          if (slash <= 0) return false;
          const suffix = normalizedDirs.get(name.slice(0, slash));
          if (suffix === undefined || !name.endsWith(suffix)) return false;
          return !includeUntracked || isRegularFile(resolve(rootDir, name));
        });
      return [...new Set(discovered)];
    } catch {
      // Unborn HEAD without commits or unavailable git falls back to directory scan.
    }
  }

  return [...normalizedDirs].flatMap(([directory, suffix]) => {
    const testRoot = resolve(rootDir, directory);
    if (!existsSync(testRoot)) return [];
    return readdirSync(testRoot, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .map((entry) => `${directory}/${entry.name}`);
  });
}
