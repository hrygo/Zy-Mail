/**
 * Authoritative Agent Handoff workspace-root resolution and strict path
 * confinement helper shared by CLI input readers, template renderers, and
 * local attachment importers.
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { paths } from "../paths.js";

function normalizeForComparison(targetPath, platform = process.platform) {
  const resolved = resolve(targetPath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Returns true if `targetPath` is inside or equal to `rootDir`, without
 * misclassifying sibling names starting with `..` (e.g. `..notes.md`).
 */
export function isPathInsideOrEqual(targetPath, rootDir, platform = process.platform) {
  if (!targetPath || !rootDir) return false;
  const normTarget = normalizeForComparison(targetPath, platform);
  const normRoot = normalizeForComparison(rootDir, platform);
  const rel = relative(normRoot, normTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

/**
 * Returns true if `targetPath` is strictly inside `rootDir` (not equal to
 * `rootDir` itself and never escaping via `..`).
 */
export function isPathStrictlyInside(targetPath, rootDir, platform = process.platform) {
  if (!targetPath || !rootDir) return false;
  const normTarget = normalizeForComparison(targetPath, platform);
  const normRoot = normalizeForComparison(rootDir, platform);
  const rel = relative(normRoot, normTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

/**
 * Canonicalize a path even when trailing segments do not yet exist.
 */
export function resolveCanonicalPath(rawPath) {
  const abs = resolve(rawPath);
  try {
    return realpathSync(abs);
  } catch {
    const trailing = [];
    let current = abs;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return abs;
      trailing.unshift(basename(current));
      current = parent;
      try {
        return join(realpathSync(current), ...trailing);
      } catch {
        // Walk up to nearest existing ancestor.
      }
    }
  }
}

/**
 * Resolve the authoritative canonical workspace root for an Agent Handoff CLI
 * invocation: prefer `ZYMAIL_AGENT_WORKSPACE_CWD`, then `ZYMAIL_CALLER_CWD`,
 * then `fallbackCwd ?? process.cwd()`. Returns `null` (fail-closed) if the
 * directory does not exist, is unreadable, or is not a directory.
 */
export function resolveAgentWorkspaceRoot({ env = process.env, fallbackCwd = null } = {}) {
  const rawCandidate = (typeof env?.ZYMAIL_AGENT_WORKSPACE_CWD === "string" && env.ZYMAIL_AGENT_WORKSPACE_CWD.trim())
    || (typeof env?.ZYMAIL_CALLER_CWD === "string" && env.ZYMAIL_CALLER_CWD.trim())
    || (typeof fallbackCwd === "string" && fallbackCwd.trim())
    || process.cwd();
  if (!rawCandidate) return null;
  try {
    const realRoot = realpathSync(resolve(rawCandidate));
    if (!statSync(realRoot).isDirectory()) return null;
    return realRoot;
  } catch {
    return null;
  }
}

/**
 * Collect canonical ZYMAIL_HOME directories to block (both module-loaded
 * `paths.home` and any explicit `env.ZYMAIL_HOME`).
 */
export function getCanonicalZymailHomes(env = process.env) {
  const homes = new Set();
  if (paths?.home) {
    homes.add(resolveCanonicalPath(paths.home));
  }
  const envHome = typeof env?.ZYMAIL_HOME === "string" ? env.ZYMAIL_HOME.trim() : "";
  if (envHome) {
    homes.add(resolveCanonicalPath(envHome));
  }
  return [...homes];
}

export function isPathInsideZymailHome(targetPath, { env = process.env, platform = process.platform } = {}) {
  if (!targetPath) return false;
  const canonicalTarget = resolveCanonicalPath(targetPath);
  return getCanonicalZymailHomes(env).some((home) => isPathInsideOrEqual(canonicalTarget, home, platform));
}

/**
 * Returns true if any path segment strictly inside `realRoot` leading to
 * `absTarget` is a symbolic link (or cannot be verified).
 */
export function hasSymlinkSegmentInsideRoot(
  realRoot,
  absTarget,
  { allowMissingLeaf = false, platform = process.platform } = {},
) {
  const normRoot = normalizeForComparison(realRoot, platform);
  let cursor = resolve(absTarget);
  let isLeaf = true;

  while (true) {
    if (normalizeForComparison(cursor, platform) === normRoot) {
      return isLeaf;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return true;

    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink()) return true;
    } catch (error) {
      if (!(allowMissingLeaf && isLeaf && error?.code === "ENOENT")) return true;
    }

    isLeaf = false;
    cursor = parent;

    try {
      const realCursor = realpathSync(cursor);
      if (normalizeForComparison(realCursor, platform) === normRoot) {
        // Reaching the workspace root is clean unless the directory node
        // itself is a symlink pointing to realRoot (e.g. `<ws>/loop -> <ws>`).
        // On macOS, `/var/folders/.../ws` has `lstatSync(...).isSymbolicLink() === false`
        // because `/var` is a higher-level OS symlink, not the workspace directory itself.
        return lstatSync(cursor).isSymbolicLink();
      }
    } catch {
      return true;
    }
  }
}

/**
 * Validate `targetPath` against the authoritative Agent Handoff workspace root.
 *
 * No-ops when not running under `desktop-agent-handoff` or when `targetPath`
 * is empty / `"-"`. Otherwise enforces:
 * 1. Authoritative workspace root resolves via `realpathSync`.
 * 2. Target (and raw path without `symlink/..` collapse) has no symlinks.
 * 3. Canonical target is strictly inside the workspace root.
 * 4. Canonical target is NOT inside `ZYMAIL_HOME`.
 * 5. No path segment inside the workspace root is a symbolic link.
 */
export function assertAgentWorkspacePath(
  targetPath,
  {
    kind = "input",
    env = process.env,
    fallbackCwd = null,
    platform = process.platform,
    onError = null,
  } = {},
) {
  if (!isAgentHandoffCaller(env) || !targetPath || targetPath === "-") {
    return { allowed: true, skipped: true, workspaceRoot: null, canonicalPath: null };
  }

  const fail = (reason, message) => {
    if (typeof onError === "function") {
      throw onError(reason, message);
    }
    throw Object.assign(new Error(message), { code: "AGENT_WORKSPACE_PATH_FORBIDDEN", reason });
  };

  if (typeof targetPath !== "string" || !targetPath.trim()) {
    fail("unreadable", `${kind} path must be a non-empty string`);
  }

  const realRoot = resolveAgentWorkspaceRoot({ env, fallbackCwd });
  if (!realRoot) {
    fail("workspace_unresolvable", `${kind} path could not be verified against working directory`);
  }

  const rawForFs = isAbsolute(targetPath) ? targetPath : join(realRoot, targetPath);
  const absTarget = isAbsolute(targetPath) ? resolve(targetPath) : resolve(realRoot, targetPath);

  let realTarget;
  if (kind === "input") {
    let rawStat;
    let absStat;
    try {
      rawStat = lstatSync(rawForFs);
      absStat = lstatSync(absTarget);
    } catch {
      fail("unreadable", `${kind} file could not be read`);
    }
    if (rawStat.isSymbolicLink() || absStat.isSymbolicLink()) {
      fail("symlink", `${kind} cannot be a symbolic link`);
    }
    if (!rawStat.isFile() || !absStat.isFile()) {
      fail("not_file", `${kind} must be a regular file`);
    }
    let realRaw;
    let realAbs;
    try {
      realRaw = realpathSync(rawForFs);
      realAbs = realpathSync(absTarget);
    } catch {
      fail("unreadable", `${kind} file could not be read`);
    }
    if (normalizeForComparison(realRaw, platform) !== normalizeForComparison(realAbs, platform)) {
      fail("symlink_segment", `${kind} path must not traverse symbolic links`);
    }
    realTarget = realRaw;
  } else {
    try {
      const stat = lstatSync(rawForFs);
      if (stat.isSymbolicLink()) {
        fail("symlink", `${kind} path cannot be a symbolic link`);
      }
      fail("exists", `${kind} path already exists`);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        // Re-throw errors emitted by `fail(...)` above.
        if (error?.code === "AGENT_WORKSPACE_PATH_FORBIDDEN" || typeof onError === "function" && error?.name !== "Error") {
          throw error;
        }
        // Check if it was thrown by custom onError (which may be any Error subclass).
        if (error?.code && !String(error.code).startsWith("E")) {
          throw error;
        }
        fail("unreadable", `${kind} path could not be inspected`);
      }
    }
    let realRawParent;
    let realAbsParent;
    try {
      realRawParent = realpathSync(dirname(rawForFs));
      realAbsParent = realpathSync(dirname(absTarget));
    } catch {
      fail("outside_workspace", `${kind} parent directory must exist inside the working directory`);
    }
    if (normalizeForComparison(realRawParent, platform) !== normalizeForComparison(realAbsParent, platform)) {
      fail("symlink_segment", `${kind} path must not traverse symbolic links`);
    }
    realTarget = join(realRawParent, basename(absTarget));
  }

  if (!isPathStrictlyInside(realTarget, realRoot, platform)) {
    fail("outside_workspace", `${kind} path must stay strictly inside the working directory`);
  }
  if (isPathInsideZymailHome(realTarget, { env, platform })) {
    fail("inside_zymail_home", `${kind} path inside ZYMAIL_HOME is forbidden`);
  }
  if (hasSymlinkSegmentInsideRoot(realRoot, absTarget, { allowMissingLeaf: kind === "output", platform })) {
    fail("symlink_segment", `${kind} path must stay inside the working directory without symlinks`);
  }

  return {
    allowed: true,
    skipped: false,
    workspaceRoot: realRoot,
    canonicalPath: realTarget,
  };
}
