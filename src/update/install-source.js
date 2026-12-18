import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readlinkSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { parseStableVersion } from "../upgrade/policy.js";

const SHA256 = /^sha256:[a-f0-9]{64}$/u;
const BUILD_ID = /^sha256:[a-f0-9]{32}$/u;

function fileStat(path) {
  try { return lstatSync(path); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function boundedRead(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error("Invalid runtime file");
    const data = Buffer.alloc(stat.size);
    if (readSync(fd, data, 0, stat.size, 0) !== stat.size) throw new Error("Runtime file changed while reading");
    return data;
  } finally {
    closeSync(fd);
  }
}

export function readVersionedReleaseRuntime(packageRoot, { allowLegacy = false } = {}) {
  try {
    const modulesDir = dirname(packageRoot);
    const versionDir = dirname(modulesDir);
    const version = basename(versionDir);
    if (basename(packageRoot) !== "zymail" || basename(modulesDir) !== "node_modules"
        || basename(dirname(versionDir)) !== "versions") return null;
    parseStableVersion(version);
    const entry = join(packageRoot, "bin", "zy-mail.js");
    const packageJson = join(packageRoot, "package.json");
    if ([packageRoot, entry, packageJson].some((path) => realpathSync(path) !== path)) return null;
    const pkg = JSON.parse(boundedRead(packageJson, 64 * 1024));
    if (pkg?.name !== "zymail" || pkg.version !== version) return null;
    const identityFile = join(versionDir, ".runtime-identity.json");
    const entry_sha256 = `sha256:${createHash("sha256").update(boundedRead(entry, 1024 * 1024)).digest("hex")}`;
    let build_id = null;
    let package_sha256 = null;
    if (fileStat(identityFile)) {
      if (realpathSync(identityFile) !== identityFile) return null;
      const identity = JSON.parse(boundedRead(identityFile, 64 * 1024));
      if (identity?.schema_version !== 1 || identity.version !== version
          || typeof identity.package_sha256 !== "string" || !SHA256.test(identity.package_sha256)
          || identity.entry_sha256 !== entry_sha256) return null;
      package_sha256 = identity.package_sha256;
      if (identity.build_id !== undefined) {
        if (typeof identity.build_id !== "string" || !BUILD_ID.test(identity.build_id)) return null;
        build_id = identity.build_id;
      }
    }
    if (!allowLegacy && !build_id) return null;
    return { identity: { version, build_id, entry_sha256 }, packageRoot, entry, versionDir, package_sha256 };
  } catch {
    return null;
  }
}

export function readActiveReleaseRuntime(paths, options) {
  if (!fileStat(paths.currentLink)?.isSymbolicLink() || !fileStat(paths.versionsDir)?.isDirectory()) return null;
  const versionDir = realpathSync(paths.currentLink);
  const version = relative(realpathSync(paths.versionsDir), versionDir);
  parseStableVersion(version);
  const active = readVersionedReleaseRuntime(join(versionDir, "node_modules", "zymail"), options);
  return realpathSync(paths.currentLink) === versionDir ? active : null;
}

/** Bind bootstrap to local runtime bytes without opening or creating a database. */
export function readManagedInstallSource({ paths, includePackage = false }) {
  const unknown = { status: "unknown", identity: null };
  try {
    const installed = readActiveReleaseRuntime(paths, { allowLegacy: true });
    if (installed) return { status: "installed", identity: installed.identity, ...(includePackage && { package_sha256: installed.package_sha256 }) };
    const upgradeRoot = join(paths.data, "upgrade");
    const markers = [
      paths.currentLink, paths.previousLink, paths.wrapperPath, paths.db, `${paths.db}-wal`, `${paths.db}-shm`,
      join(upgradeRoot, "maintenance.json"), join(paths.data, "migration", "activation-marker.json"),
    ];
    if (markers.some((path) => fileStat(path))) return unknown;
    for (const directory of [paths.versionsDir, join(upgradeRoot, "jobs")]) {
      const stat = fileStat(directory);
      if (stat && (!stat.isDirectory() || readdirSync(directory).length)) return unknown;
    }
    return { status: "fresh", identity: null };
  } catch {
    return unknown;
  }
}

export function sameManagedInstallSource(left, right) {
  return left === null || right === null
    ? left === right
    : Boolean(left && right) && left.version === right.version && left.build_id === right.build_id
      && left?.entry_sha256 === right?.entry_sha256;
}

/**
 * Classify why `readManagedInstallSource` returned `unknown` without exposing
 * absolute filesystem paths or reading sensitive user data.
 */
export function diagnoseUnknownInstallSource({ paths } = {}) {
  const hints = [];
  let legacyPackage = null;
  try {
    if (paths?.wrapperPath) {
      const wrapperStat = fileStat(paths.wrapperPath);
      if (wrapperStat) {
        hints.push("unmanaged_wrapper");
        let text = null;
        if (wrapperStat.isFile() && wrapperStat.size <= 64 * 1024) {
          text = boundedRead(paths.wrapperPath, 64 * 1024).toString("utf8");
        } else if (wrapperStat.isSymbolicLink()) {
          // POSIX global npm installs link the command straight at the
          // package entry. Read the link text, never the absolute target, and
          // only keep the matching package name.
          try { text = readlinkSync(paths.wrapperPath); } catch { text = null; }
        }
        const match = text === null
          ? null
          : /node_modules[\\/]+((?:@[^\\/\s"']+[\\/]+)?[^\\/\s"']+)[\\/]+bin[\\/]+zy-mail\.js/i.exec(text);
        // Windows .cmd files spell scoped names with a backslash. Normalize
        // before validating so `@org\mail-cli` is recognized, not dropped.
        const candidate = match?.[1]?.replace(/\\/g, "/") ?? null;
        if (candidate && /^[a-z0-9@._/-]{1,80}$/i.test(candidate)) {
          legacyPackage = candidate;
          hints.push("legacy_npm_package");
        }
      }
    }
    if (paths?.currentLink && fileStat(paths.currentLink)) hints.push("invalid_current_runtime");
    if (paths?.db && fileStat(paths.db)) hints.push("existing_database");
    if (paths?.versionsDir) {
      const stat = fileStat(paths.versionsDir);
      if (stat?.isDirectory() && readdirSync(paths.versionsDir).length > 0) hints.push("unmanaged_versions_dir");
    }
  } catch {
    /* keep diagnostics bounded and non-throwing */
  }
  return { hints: [...new Set(hints)], legacyPackage };
}
