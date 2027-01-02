/**
 * Authoritative Agent Handoff workspace-root resolution and strict path
 * confinement helper shared by CLI input readers, template renderers, and
 * local attachment importers.
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { posix as posixPath, win32 as win32Path } from "node:path";

import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { paths } from "../paths.js";

function pathApiFor(platform = process.platform) {
  return platform === "win32" ? win32Path : posixPath;
}

function normalizeForComparison(targetPath, platform = process.platform) {
  const resolved = pathApiFor(platform).resolve(targetPath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Join `targetPath` onto `baseDir` without collapsing `..` segments (unlike
 * `path.join`), so `<symlink>/..` traversals remain visible to `lstatSync`.
 */
export function joinRawPreservingTraversal(baseDir, targetPath, platform = process.platform) {
  const pathApi = pathApiFor(platform);
  if (pathApi.isAbsolute(targetPath)) return targetPath;
  if (baseDir.endsWith("/") || baseDir.endsWith("\\")) return `${baseDir}${targetPath}`;
  return `${baseDir}${pathApi.sep}${targetPath}`;
}

/**
 * Returns true if `targetPath` is inside or equal to `rootDir`, without
 * misclassifying sibling names starting with `..` (e.g. `..notes.md`).
 */
export function isPathInsideOrEqual(targetPath, rootDir, platform = process.platform) {
  if (!targetPath || !rootDir) return false;
  const pathApi = pathApiFor(platform);
  const normTarget = normalizeForComparison(targetPath, platform);
  const normRoot = normalizeForComparison(rootDir, platform);
  const rel = pathApi.relative(normRoot, normTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !pathApi.isAbsolute(rel));
}

/**
 * Returns true if `targetPath` is strictly inside `rootDir` (not equal to
 * `rootDir` itself and never escaping via `..`).
 */
export function isPathStrictlyInside(targetPath, rootDir, platform = process.platform) {
  if (!targetPath || !rootDir) return false;
  const pathApi = pathApiFor(platform);
  const normTarget = normalizeForComparison(targetPath, platform);
  const normRoot = normalizeForComparison(rootDir, platform);
  const rel = pathApi.relative(normRoot, normTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !pathApi.isAbsolute(rel);
}

/**
 * Canonicalize a path even when trailing segments do not yet exist.
 */
export function resolveCanonicalPath(rawPath, platform = process.platform) {
  const pathApi = pathApiFor(platform);
  const abs = pathApi.resolve(rawPath);
  try {
    return realpathSync(abs);
  } catch {
    const trailing = [];
    let current = abs;
    while (true) {
      const parent = pathApi.dirname(current);
      if (parent === current) return abs;
      trailing.unshift(pathApi.basename(current));
      current = parent;
      try {
        return pathApi.join(realpathSync(current), ...trailing);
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
    const realRoot = realpathSync(pathApiFor().resolve(rawCandidate));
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
 * `rawTargetPath` is a symbolic link, traverses `..` across a symlink or out of
 * `realRoot`, or cannot be verified.
 *
 * Uses raw un-collapsed segment-by-segment `lstatSync` (never `path.join`) so
 * `<symlink>/..` traversals cannot be hidden by normalization.
 */
export function hasSymlinkSegmentInsideRoot(
  realRoot,
  rawTargetPath,
  { allowMissingLeaf = false, allowRoot = false, platform = process.platform } = {},
) {
  if (!realRoot || typeof rawTargetPath !== "string" || !rawTargetPath.trim()) return true;
  let canonicalRoot;
  try {
    canonicalRoot = realpathSync(realRoot);
  } catch {
    return true;
  }
  const pathApi = pathApiFor(platform);
  const normRoot = normalizeForComparison(canonicalRoot, platform);
  const rawForFs = joinRawPreservingTraversal(canonicalRoot, rawTargetPath, platform);
  const rootPrefix = pathApi.parse(rawForFs).root;
  if (!rootPrefix) return true;

  const rest = rawForFs.slice(rootPrefix.length);
  const segments = rest.split(/[\\/]+/u).filter(Boolean);

  let current = rootPrefix;
  let insideRoot = false;
  const relativeSegments = [];

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];

    if (!insideRoot) {
      if (seg === ".") continue;
      current = joinRawPreservingTraversal(current, seg, platform);
      let realCurrent;
      try {
        realCurrent = realpathSync(current);
      } catch {
        continue;
      }
      if (normalizeForComparison(realCurrent, platform) === normRoot) {
        try {
          // On macOS, `/var/folders/.../ws` has `lstatSync(...).isSymbolicLink() === false`
          // because `/var` is a higher-level OS symlink, not the workspace directory itself.
          if (lstatSync(current).isSymbolicLink()) return true;
        } catch {
          return true;
        }
        insideRoot = true;
        current = canonicalRoot;
      }
      continue;
    }

    if (seg === ".") continue;
    if (seg === "..") {
      if (relativeSegments.length === 0) return true;
      relativeSegments.pop();
      current = relativeSegments.length > 0 ? pathApi.join(canonicalRoot, ...relativeSegments) : canonicalRoot;
      continue;
    }

    const nextPath = joinRawPreservingTraversal(current, seg, platform);
    const hasMoreNonDot = segments.slice(i + 1).some((s) => s !== ".");
    try {
      const stat = lstatSync(nextPath);
      if (stat.isSymbolicLink()) return true;
    } catch (error) {
      if (!(allowMissingLeaf && !hasMoreNonDot && error?.code === "ENOENT")) {
        return true;
      }
    }
    relativeSegments.push(seg);
    current = nextPath;
  }

  if (!insideRoot) return true;
  if (relativeSegments.length === 0) return !allowRoot;
  return false;
}

export function isForbiddenZymailWriteTarget(targetPath, { platform = process.platform } = {}) {
  if (typeof targetPath !== "string" || !targetPath) return false;
  const pathApi = pathApiFor(platform);
  const base = pathApi.basename(targetPath);
  if (!base) return false;
  if (platform === "win32" && (base.includes(":") || /[.\s]$/u.test(base))) {
    return true;
  }
  const stripped = base.replace(/:.*$/u, "").replace(/[.\s]+$/u, "");
  return /^zy-mail(?:\.[^.]+)*$/iu.test(stripped);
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

  const pathApi = pathApiFor(platform);
  const rawForFs = joinRawPreservingTraversal(realRoot, targetPath, platform);
  const absTarget = pathApi.isAbsolute(targetPath) ? pathApi.resolve(targetPath) : pathApi.resolve(realRoot, targetPath);

  if (kind === "output" && (
    isForbiddenZymailWriteTarget(targetPath, { platform })
    || isForbiddenZymailWriteTarget(absTarget, { platform })
  )) {
    fail("forbidden_target", `${kind} path targeting zy-mail binary name is forbidden`);
  }

  if (hasSymlinkSegmentInsideRoot(realRoot, rawForFs, { allowMissingLeaf: kind === "output", allowRoot: false, platform })) {
    fail("symlink_segment", `${kind} path must stay inside the working directory without symlinks`);
  }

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
    let existingStat = null;
    try {
      existingStat = lstatSync(rawForFs);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        fail("unreadable", `${kind} path could not be inspected`);
      }
    }
    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        fail("symlink", `${kind} path cannot be a symbolic link`);
      }
      fail("exists", `${kind} path already exists`);
    }
    let realRawParent;
    let realAbsParent;
    try {
      realRawParent = realpathSync(pathApi.dirname(rawForFs));
      realAbsParent = realpathSync(pathApi.dirname(absTarget));
    } catch {
      fail("outside_workspace", `${kind} parent directory must exist inside the working directory`);
    }
    if (normalizeForComparison(realRawParent, platform) !== normalizeForComparison(realAbsParent, platform)) {
      fail("symlink_segment", `${kind} path must not traverse symbolic links`);
    }
    realTarget = pathApi.join(realRawParent, pathApi.basename(absTarget));
  }

  if (kind === "output" && isForbiddenZymailWriteTarget(realTarget, { platform })) {
    fail("forbidden_target", `${kind} path targeting zy-mail binary name is forbidden`);
  }
  if (!isPathStrictlyInside(realTarget, realRoot, platform)) {
    fail("outside_workspace", `${kind} path must stay strictly inside the working directory`);
  }
  if (isPathInsideZymailHome(realTarget, { env, platform })) {
    fail("inside_zymail_home", `${kind} path inside ZYMAIL_HOME is forbidden`);
  }

  return {
    allowed: true,
    skipped: false,
    workspaceRoot: realRoot,
    canonicalPath: realTarget,
  };
}
