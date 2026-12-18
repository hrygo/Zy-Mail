/**
 * Anchor the production dependency graph of a signed release package.
 *
 * npm ignores a shrinkwrap that travels inside a dependency tarball: when the
 * installer runs `npm install <tarball>`, only the root project's lock decides
 * versions, and every edge is resolved again against the selected registry.
 * The release package therefore carries its lock as an ordinary file. The
 * installer writes that lock to the staging root and runs `npm ci`, which
 * installs exactly the recorded versions and verifies every integrity hash.
 * Mirrors can still choose how fast a tarball arrives, but not what it contains.
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { safeSpawnSync } from "./process.js";

export const DEPENDENCY_LOCK_MEMBER = "package/config/release-dependency-lock.json";
const PACKAGE_MEMBER = "package/package.json";
const PUBLIC_MIRROR_HOSTS = new Set(["registry.npmjs.org", "registry.npmmirror.com"]);
const MAX_MEMBER_BYTES = 8 * 1024 * 1024;

function lockError(message) {
  return Object.assign(new Error(`RUNTIME_INSTALL_FAILED: ${message}`), { code: "RUNTIME_INSTALL_FAILED" });
}

function tarOptions({ env, platform }) {
  return { encoding: "utf8", env, platform, maxBuffer: MAX_MEMBER_BYTES, stdio: ["ignore", "pipe", "pipe"] };
}

/** Read selected regular-file members from an npm tarball without extracting it. */
function readMembers(packagePath, members, { env, platform }) {
  let listing;
  try {
    listing = safeSpawnSync("tar", ["-tzf", packagePath], tarOptions({ env, platform }));
  } catch {
    throw lockError("发行包无法读取；在线安装需要系统 tar（Windows 10 及以上自带）");
  }
  if (listing.status !== 0) throw lockError(`发行包无法读取（tar exit ${listing.status}）`);
  const names = new Set(String(listing.stdout).split(/\r?\n/u));
  const result = new Map();
  for (const member of members) {
    if (!names.has(member)) continue;
    const output = safeSpawnSync("tar", ["-xOzf", packagePath, member], {
      ...tarOptions({ env, platform }),
      encoding: null,
    });
    if (output.status !== 0 || !Buffer.isBuffer(output.stdout)) {
      throw lockError(`发行包成员无法读取：${member}`);
    }
    result.set(member, output.stdout);
  }
  return result;
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes));
  } catch {
    throw lockError(`发行包内的 ${label} 不是合法 JSON`);
  }
}

function sameEntries(left, right) {
  const a = Object.entries(left ?? {}).sort(([x], [y]) => x.localeCompare(y));
  const b = Object.entries(right ?? {}).sort(([x], [y]) => x.localeCompare(y));
  return a.length === b.length && a.every(([key, value], index) => key === b[index][0] && value === b[index][1]);
}

/**
 * Point registry tarballs at the selected mirror. The path (including a private
 * registry prefix) is preserved and the integrity hash still decides the bytes,
 * so a mirror can only affect reachability. Non-registry URLs (git, file) are
 * left untouched.
 */
function rewriteResolved(lock, registry) {
  if (!registry) return 0;
  let base;
  try {
    base = new URL(registry);
  } catch {
    throw lockError("依赖源地址不是合法 URL");
  }
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password) {
    throw lockError("依赖源必须是无凭据的 HTTP(S) 地址");
  }
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  let rewritten = 0;
  for (const entry of Object.values(lock.packages ?? {})) {
    if (!entry || typeof entry !== "object" || typeof entry.resolved !== "string") continue;
    let resolved;
    try {
      resolved = new URL(entry.resolved);
    } catch {
      continue;
    }
    if (!["https:", "http:"].includes(resolved.protocol) || !PUBLIC_MIRROR_HOSTS.has(resolved.host)) continue;
    const target = new URL(resolved.pathname.replace(/^\/+/u, ""), base);
    target.search = resolved.search;
    target.hash = resolved.hash;
    if (target.href !== entry.resolved) {
      entry.resolved = target.href;
      rewritten += 1;
    }
  }
  return rewritten;
}

/**
 * Write the package's own package.json and lock to the staging root when the
 * release carries them. Returns `anchored: false` for packages built before the
 * lock existed so an update from an older release keeps its old install path.
 */
export function materializeDependencyLock({
  packagePath, stageDir, version = null, registry = null, env = process.env, platform = process.platform,
} = {}) {
  const members = readMembers(packagePath, [PACKAGE_MEMBER, DEPENDENCY_LOCK_MEMBER], { env, platform });
  const lockBytes = members.get(DEPENDENCY_LOCK_MEMBER);
  if (!lockBytes) return { anchored: false };
  const packageJson = parseJson(members.get(PACKAGE_MEMBER), "package.json");
  const lock = parseJson(lockBytes, "release-dependency-lock.json");
  if (typeof packageJson?.name !== "string" || typeof packageJson?.version !== "string") {
    throw lockError("发行包 package.json 缺少 name/version");
  }
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/u.test(packageJson.name)) {
    throw lockError("发行包名称不合法");
  }
  if (version && packageJson.version !== version) {
    throw lockError(`发行包版本 ${packageJson.version} 与目标 ${version} 不一致`);
  }
  if (lock?.name !== packageJson.name || lock?.version !== packageJson.version) {
    throw lockError("依赖锁与发行包的 name/version 不一致");
  }
  if (!Number.isInteger(lock.lockfileVersion) || lock.lockfileVersion < 2 || !lock.packages) {
    throw lockError("依赖锁版本不受支持");
  }
  const root = lock.packages[""];
  if (!root || root.name !== packageJson.name || root.version !== packageJson.version) {
    throw lockError("依赖锁根包与发行包不一致");
  }
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    if (!sameEntries(packageJson[field], root[field])) {
      throw lockError(`依赖锁与 package.json 的 ${field} 不同步`);
    }
  }
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!entry || typeof entry !== "object" || typeof entry.resolved !== "string") continue;
    if (/^https?:/u.test(entry.resolved) && typeof entry.integrity !== "string") {
      throw lockError(`依赖锁条目缺少 integrity：${path || "."}`);
    }
  }
  const rewritten = rewriteResolved(lock, registry);
  mkdirSync(stageDir, { recursive: true });
  writeFileSync(join(stageDir, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(stageDir, "package-lock.json"), `${JSON.stringify(lock)}\n`, { mode: 0o600 });
  return { anchored: true, rewritten, packageJson };
}

/** Unpack the product files after `npm ci` installed the anchored dependency tree. */
export function extractNpmPackage({ packagePath, destination, env = process.env, platform = process.platform } = {}) {
  mkdirSync(dirname(destination), { recursive: true });
  const temp = mkdtempSync(join(dirname(destination), ".npm-package-"));
  try {
    let result;
    try {
      result = safeSpawnSync("tar", ["-xzf", packagePath, "-C", temp], tarOptions({ env, platform }));
    } catch {
      throw lockError("无法解压发行包；在线安装需要系统 tar（Windows 10 及以上自带）");
    }
    if (result.status !== 0) throw lockError(`无法解压发行包（tar exit ${result.status}）`);
    const root = join(temp, "package");
    if (!existsSync(join(root, "package.json"))) throw lockError("发行包缺少 package/package.json");
    renameSync(root, destination);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
