import {
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { posix, win32 } from "node:path";
import { spawnSync } from "node:child_process";

import { safeSpawnSync } from "./process.js";

const PACKAGE_NAME = "zymail";
const PACKAGE_ENTRY = "node_modules/zymail/bin/zy-mail.js";
const DEFAULT_FS_OPS = { lstatSync, readFileSync, readlinkSync, realpathSync, unlinkSync };

function pathApiFor(platform) {
  return platform === "win32" ? win32 : posix;
}

function entryNames(platform) {
  return platform === "win32"
    ? ["zy-mail.cmd", "zy-mail.ps1", "zy-mail"]
    : ["zy-mail"];
}

function comparablePath(value, platform) {
  const pathApi = pathApiFor(platform);
  const normalized = pathApi.normalize(String(value));
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function uniquePaths(values, platform) {
  const seen = new Set();
  return values.filter((value) => {
    if (!value) return false;
    const key = comparablePath(value, platform);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function packageEntryPath(value, platform) {
  const pathApi = pathApiFor(platform);
  const normalized = pathApi.normalize(String(value));
  const portable = normalized.replaceAll("\\", "/").toLowerCase();
  const marker = `/${PACKAGE_ENTRY}`;
  if (!portable.endsWith(marker)) return null;
  return {
    packageRoot: normalized.slice(0, normalized.length - marker.length),
    target: normalized,
  };
}

function resolveLinkTarget(candidatePath, linkTarget, platform) {
  const pathApi = pathApiFor(platform);
  return pathApi.normalize(pathApi.resolve(pathApi.dirname(candidatePath), linkTarget));
}

function isExecutableFile(stat, platform, candidatePath) {
  if (!stat?.isFile?.()) return false;
  if (platform === "win32") return true;
  if (pathApiFor(platform).extname(candidatePath).toLowerCase() === ".cmd") return true;
  return (stat.mode & 0o111) !== 0;
}

function readPackageName(packageRoot, fsOps, platform) {
  const pathApi = pathApiFor(platform);
  try {
    const metadata = JSON.parse(fsOps.readFileSync(pathApi.join(packageRoot, "package.json"), "utf8"));
    return metadata?.name === PACKAGE_NAME ? PACKAGE_NAME : metadata?.name || null;
  } catch {
    return null;
  }
}

function classifySymlink(candidatePath, linkTarget, platform, fsOps) {
  const resolvedTarget = resolveLinkTarget(candidatePath, linkTarget, platform);
  const packageEntry = packageEntryPath(resolvedTarget, platform);
  if (!packageEntry) {
    return { owned: false, kind: "symlink", reason: "target_is_not_zymail", target: resolvedTarget };
  }
  const packageName = readPackageName(packageEntry.packageRoot, fsOps, platform);
  if (packageName && packageName !== PACKAGE_NAME) {
    return { owned: false, kind: "symlink", reason: "package_name_mismatch", target: resolvedTarget };
  }
  return {
    owned: true,
    kind: "package_symlink",
    reason: packageName ? "zymail_package" : "zymail_package_path",
    target: resolvedTarget,
  };
}

function classifyRegularFile(candidatePath, stat, platform, fsOps) {
  if (!isExecutableFile(stat, platform, candidatePath)) {
    return { owned: false, kind: "file", reason: "not_executable" };
  }
  let content;
  try {
    content = fsOps.readFileSync(candidatePath, { encoding: "utf8", flag: "r" }).slice(0, 128 * 1024);
  } catch {
    return { owned: false, kind: "file", reason: "cannot_read" };
  }
  const portable = content.replaceAll("\\", "/").toLowerCase();
  if (!portable.includes(PACKAGE_ENTRY)) {
    return { owned: false, kind: "file", reason: "target_not_found" };
  }
  const kind = /(?:^|\/)current\/node_modules\/zymail\/bin\/zy-mail\.js/.test(portable)
    ? "project_wrapper"
    : "npm_shim";
  return { owned: true, kind, reason: "zymail_package_entry" };
}

/**
 * Classify a candidate without executing it. Only an explicit npm/package
 * target is considered owned by Zy-Mail.
 */
export function classifyCliEntrypoint(candidatePath, { platform = process.platform, fsOps = DEFAULT_FS_OPS } = {}) {
  const ops = { ...DEFAULT_FS_OPS, ...fsOps };
  let stat;
  try {
    stat = ops.lstatSync(candidatePath);
  } catch (error) {
    if (error?.code === "ENOENT") return { owned: false, kind: "missing", reason: "not_found" };
    return { owned: false, kind: "unknown", reason: "cannot_stat", code: error?.code || "STAT_FAILED" };
  }
  if (stat.isSymbolicLink?.()) {
    let linkTarget;
    try {
      linkTarget = ops.readlinkSync(candidatePath);
    } catch (error) {
      return { owned: false, kind: "symlink", reason: "cannot_read_link", code: error?.code || "READLINK_FAILED" };
    }
    return classifySymlink(candidatePath, linkTarget, platform, ops);
  }
  return classifyRegularFile(candidatePath, stat, platform, ops);
}

/**
 * Derive all platform-specific CLI candidate paths from PATH and npm prefix.
 * `npmPrefix` is the output of `npm prefix -g`; it is intentionally not a
 * hard-coded Homebrew, Unix, or Windows location.
 */
export function candidateCliPaths({
  pathValue = process.env.PATH || "",
  npmPrefix = "",
  additionalDirs = [],
  platform = process.platform,
} = {}) {
  const pathApi = pathApiFor(platform);
  const dirs = String(pathValue)
    .split(pathApi.delimiter)
    .filter(Boolean)
    .concat(additionalDirs || []);
  if (npmPrefix) dirs.push(platform === "win32" ? npmPrefix : pathApi.join(npmPrefix, "bin"));
  return uniquePaths(
    dirs.flatMap((directory) => entryNames(platform).map((name) => pathApi.join(directory, name))),
    platform,
  );
}

/** Resolve npm's global prefix without assuming how Node/npm was installed. */
export function resolveNpmGlobalPrefix({
  platform = process.platform,
  npmCommand = platform === "win32" ? "npm.cmd" : "npm",
  spawnImpl = spawnSync,
  env = process.env,
  readFileImpl,
  existsImpl,
  nodePath,
} = {}) {
  let result;
  try {
    result = safeSpawnSync(npmCommand, ["prefix", "-g"], {
      encoding: "utf8",
      env,
      maxBuffer: 1024 * 1024,
      platform,
      spawnSyncImpl: spawnImpl,
      ...(readFileImpl ? { readFileImpl } : {}),
      ...(existsImpl ? { existsImpl } : {}),
      ...(nodePath ? { nodePath } : {}),
    });
  } catch {
    return "";
  }
  if (result?.status !== 0) return "";
  return String(result.stdout || "").trim().split(/\r?\n/)[0] || "";
}

function samePathOrTarget(candidatePath, keepPaths, platform, fsOps) {
  const candidateKey = comparablePath(candidatePath, platform);
  if (keepPaths.some((keepPath) => comparablePath(keepPath, platform) === candidateKey)) return true;
  try {
    const candidateReal = comparablePath(fsOps.realpathSync(candidatePath), platform);
    return keepPaths.some((keepPath) => {
      try { return comparablePath(fsOps.realpathSync(keepPath), platform) === candidateReal; }
      catch { return false; }
    });
  } catch {
    return false;
  }
}

function isInTrustedDirectory(candidatePath, trustedDirs, platform) {
  const pathApi = pathApiFor(platform);
  const candidateDir = comparablePath(pathApi.dirname(candidatePath), platform);
  return trustedDirs.some((directory) => comparablePath(directory, platform) === candidateDir);
}

function cleanupError(error) {
  return {
    code: error?.code || "CLI_CLEANUP_FAILED",
    message: String(error?.message || "could not remove the old Zy-Mail entrypoint").slice(0, 240),
  };
}

/**
 * Remove only statically identified old Zy-Mail entrypoints. The active
 * installer wrapper is protected by `keepPaths`.
 */
export function cleanupCliEntrypoints({
  pathValue = process.env.PATH || "",
  npmPrefix = "",
  additionalDirs = [],
  keepPaths = [],
  trustedDirs = [],
  platform = process.platform,
  candidatePaths = null,
  fsOps = DEFAULT_FS_OPS,
} = {}) {
  const ops = { ...DEFAULT_FS_OPS, ...fsOps };
  const candidates = uniquePaths(
    candidatePaths || candidateCliPaths({ pathValue, npmPrefix, additionalDirs, platform }),
    platform,
  );
  const removed = [];
  const retained = [];
  const errors = [];
  const inspected = [];
  const pathApi = pathApiFor(platform);
  const trustedWrapperDirs = uniquePaths(
    [...trustedDirs, ...(npmPrefix ? [platform === "win32" ? npmPrefix : pathApi.join(npmPrefix, "bin")] : [])],
    platform,
  );

  for (const candidatePath of candidates) {
    if (samePathOrTarget(candidatePath, keepPaths, platform, ops)) {
      retained.push({ path: candidatePath, reason: "active_entrypoint" });
      continue;
    }
    const classification = classifyCliEntrypoint(candidatePath, { platform, fsOps: ops });
    if (classification.kind === "missing") continue;
    inspected.push({ path: candidatePath, ...classification });
    if (!classification.owned) {
      retained.push({ path: candidatePath, reason: classification.reason });
      continue;
    }
    if (classification.kind === "project_wrapper" && !isInTrustedDirectory(candidatePath, trustedWrapperDirs, platform)) {
      retained.push({ path: candidatePath, reason: "project_wrapper_outside_trusted_dir" });
      continue;
    }
    try {
      ops.unlinkSync(candidatePath);
      removed.push(candidatePath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      const safe = cleanupError(error);
      errors.push({ path: candidatePath, ...safe });
    }
  }

  const nextActions = errors.map((error) => ({
    code: "REMOVE_OLD_CLI",
    action: `请手动移除旧 Zy-Mail CLI 入口后重新运行安装器（${error.path}）`,
    interactive: true,
    secret: false,
  }));
  return {
    status: errors.length ? "needs_user_action" : "ready",
    removed,
    retained,
    errors,
    inspected,
    next_actions: nextActions,
  };
}
