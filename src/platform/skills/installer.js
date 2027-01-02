import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { readSkillEntryProfile, validateSkillBundle } from "../../skill/validator.js";

export const SKILL_HOST_LOCK_FILENAME = ".zy-mail-skill.lock";
const SKILL_HOST_LOCK_STALE_MS = 30_000;
const SKILL_HOST_LOCK_WAIT_MS = 5_000;
const SKILL_HOST_MAX_IMMEDIATE_RETRIES = 4;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const heldSkillHostLocks = new Map();

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

function hostParentFor(host, target) {
  return typeof host === "object" && typeof host?.parent === "string"
    ? host.parent
    : dirname(dirname(target));
}

function inspectLockFile(lockPath, staleLockMs) {
  let stat;
  try {
    stat = lstatSync(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false };
    return { exists: true, stale: false, pid: null, token: null, mtimeMs: null };
  }
  const now = Date.now();
  if (stat.isSymbolicLink()) {
    return { exists: true, stale: true, pid: null, token: null, mtimeMs: stat.mtimeMs };
  }
  if (!stat.isFile()) {
    return { exists: true, stale: now - stat.mtimeMs > staleLockMs, pid: null, token: null, mtimeMs: stat.mtimeMs };
  }
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    const pid = Number.isInteger(parsed?.pid) ? parsed.pid : null;
    const token = typeof parsed?.token === "string" ? parsed.token : null;
    const createdAt = typeof parsed?.createdAt === "number" && Number.isFinite(parsed.createdAt)
      ? parsed.createdAt
      : null;
    if (pid !== null && isPidDead(pid)) {
      return { exists: true, stale: true, pid, createdAt, token, mtimeMs: stat.mtimeMs };
    }
    if (createdAt !== null && (now - createdAt > staleLockMs)) {
      return { exists: true, stale: true, pid, createdAt, token, mtimeMs: stat.mtimeMs };
    }
    if (pid === null || createdAt === null) {
      return { exists: true, stale: now - stat.mtimeMs > staleLockMs, pid, createdAt, token, mtimeMs: stat.mtimeMs };
    }
    return { exists: true, stale: false, pid, createdAt, token, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false };
    return { exists: true, stale: now - stat.mtimeMs > staleLockMs, pid: null, token: null, mtimeMs: stat.mtimeMs };
  }
}

function isRetryableLockFsError(error) {
  return error?.code === "EBUSY" || error?.code === "EPERM" || error?.code === "EACCES";
}

function removeEntrySafe(targetPath) {
  if (!lstatExists(targetPath)) return;
  if (lstatSync(targetPath).isDirectory()) {
    rmSync(targetPath, { recursive: true, force: true });
  } else {
    unlinkSync(targetPath);
  }
}

function reclaimStaleLockFile(lockPath, staleInfo, staleLockMs) {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimToken = randomBytes(8).toString("hex");
  let reclaimFd = null;
  try {
    reclaimFd = openSync(reclaimPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    writeSync(
      reclaimFd,
      Buffer.from(`${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: reclaimToken })}\n`, "utf8"),
    );
    closeSync(reclaimFd);
    reclaimFd = null;
  } catch (gateError) {
    if (reclaimFd !== null) {
      try { closeSync(reclaimFd); } catch {}
      try { unlinkSync(reclaimPath); } catch {}
      reclaimFd = null;
    }
    if (gateError?.code === "EEXIST") {
      let gateReclaimed = false;
      const gateInfo = inspectLockFile(reclaimPath, staleLockMs);
      if (gateInfo.exists && gateInfo.stale) {
        const tmpReclaimPath = `${reclaimPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
        try {
          renameSync(reclaimPath, tmpReclaimPath);
          gateReclaimed = true;
          try {
            removeEntrySafe(tmpReclaimPath);
          } catch (unlinkError) {
            if (unlinkError?.code !== "ENOENT" && !isRetryableLockFsError(unlinkError)) {
              throw unlinkError;
            }
          }
        } catch (renameError) {
          if (renameError?.code !== "ENOENT" && !isRetryableLockFsError(renameError)) {
            throw renameError;
          }
        }
      }
      return { reclaimed: false, busy: !gateReclaimed, gateReclaimed };
    }
    if (isRetryableLockFsError(gateError)) return { reclaimed: false, busy: true };
    throw gateError;
  }

  const stillOwnsReclaimGate = () => {
    try {
      const gateStat = lstatSync(reclaimPath);
      if (gateStat.isSymbolicLink() || !gateStat.isFile()) return false;
      const parsed = JSON.parse(readFileSync(reclaimPath, "utf8"));
      return Boolean(parsed && typeof parsed === "object" && parsed.token === reclaimToken);
    } catch {
      return false;
    }
  };

  try {
    const current = inspectLockFile(lockPath, staleLockMs);
    if (!current.exists) return { reclaimed: true, busy: false };
    if (!current.stale) return { reclaimed: false, busy: false };
    if (staleInfo.token !== null && current.token !== staleInfo.token) {
      return { reclaimed: false, busy: false };
    }
    if (staleInfo.token === null && staleInfo.mtimeMs !== null && current.mtimeMs !== staleInfo.mtimeMs) {
      return { reclaimed: false, busy: false };
    }
    if (!stillOwnsReclaimGate()) {
      return { reclaimed: false, busy: true };
    }
    const tmpPath = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      renameSync(lockPath, tmpPath);
    } catch (renameError) {
      if (renameError?.code === "ENOENT") return { reclaimed: true, busy: false };
      if (isRetryableLockFsError(renameError)) return { reclaimed: false, busy: true };
      if (renameError?.code === "EISDIR") {
        rmSync(lockPath, { recursive: true, force: true });
        return { reclaimed: true, busy: false };
      }
      throw renameError;
    }
    try {
      removeEntrySafe(tmpPath);
    } catch (unlinkError) {
      if (unlinkError?.code !== "ENOENT" && !isRetryableLockFsError(unlinkError)) {
        throw unlinkError;
      }
    }
    return { reclaimed: true, busy: false };
  } finally {
    releaseLockFile(reclaimPath, reclaimToken);
  }
}

function releaseLockFile(lockPath, token) {
  try {
    const stat = lstatSync(lockPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || parsed.token !== token) return;
  } catch {
    // Fail-closed: if the lock file is missing, busy, unreadable, or corrupt/mid-write
    // (including JSON.parse SyntaxError), never unlink a lock we cannot prove we own.
    return;
  }
  try {
    unlinkSync(lockPath);
  } catch {
    // Best-effort cleanup; never throw out of finally (e.g. Windows EBUSY/EPERM).
  }
}

/**
 * Acquire a cross-process atomic lock at `<host.parent>/.zy-mail-skill.lock`
 * around single-host Skill mutations, with process-local reentrancy and stale
 * lock reclaim (dead PID or age > 30s).
 */
export function withSkillHostLock(host, fn, {
  createParent = true,
  lockTimeoutMs = SKILL_HOST_LOCK_WAIT_MS,
  staleLockMs = SKILL_HOST_LOCK_STALE_MS,
} = {}) {
  const target = hostPath(host);
  const parent = hostParentFor(host, target);
  if (!existsSync(parent)) {
    if (!createParent) return fn();
    mkdirSync(parent, { recursive: true });
  }
  const lockPath = join(parent, SKILL_HOST_LOCK_FILENAME);
  const lockKey = process.platform === "win32" ? resolve(lockPath).toLowerCase() : resolve(lockPath);
  const existing = heldSkillHostLocks.get(lockKey);
  if (existing) {
    existing.depth += 1;
    try {
      return fn();
    } finally {
      existing.depth -= 1;
    }
  }

  const token = randomBytes(8).toString("hex");
  const nonBlocking = lockTimeoutMs <= 0;
  const deadline = Date.now() + Math.max(0, lockTimeoutMs);
  let immediateRetries = 0;
  let delayMs = 20;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        const payload = `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token })}\n`;
        writeSync(fd, Buffer.from(payload, "utf8"));
      } catch (writeError) {
        try { closeSync(fd); } catch {}
        try { unlinkSync(lockPath); } catch {}
        throw writeError;
      }
      closeSync(fd);
      acquired = true;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const info = inspectLockFile(lockPath, staleLockMs);
      if (!info.exists) {
        if (immediateRetries < SKILL_HOST_MAX_IMMEDIATE_RETRIES && (nonBlocking || Date.now() < deadline)) {
          immediateRetries += 1;
          continue;
        }
      } else if (info.stale) {
        const reclaimed = reclaimStaleLockFile(lockPath, info, staleLockMs);
        if (reclaimed.reclaimed || reclaimed.gateReclaimed) {
          if (immediateRetries < SKILL_HOST_MAX_IMMEDIATE_RETRIES && (nonBlocking || Date.now() < deadline)) {
            immediateRetries += 1;
            continue;
          }
        }
      }
      const remaining = nonBlocking ? 0 : deadline - Date.now();
      if (remaining <= 0) {
        const lockError = new Error(
          `SKILL_HOST_LOCKED: skill host lock is held by pid ${info.pid ?? "unknown"} (${lockPath})`,
        );
        lockError.code = "SKILL_HOST_LOCKED";
        lockError.lockPath = lockPath;
        lockError.holderPid = info.pid ?? null;
        throw lockError;
      }
      sleepSync(Math.min(delayMs, remaining));
      delayMs = Math.min(delayMs * 2, 100);
    }
  }

  heldSkillHostLocks.set(lockKey, { token, depth: 1 });
  try {
    return fn();
  } finally {
    const entry = heldSkillHostLocks.get(lockKey);
    if (entry) {
      entry.depth -= 1;
      if (entry.depth <= 0) {
        heldSkillHostLocks.delete(lockKey);
        releaseLockFile(lockPath, token);
      }
    }
  }
}

/**
 * Reclaim orphan `.zy-mail-backups/<skillName>/<pid>-*` backup directories,
 * orphan `staging-<pid>-*` directories, and dead-PID `.zy-mail-skill.lock.stale-*`
 * files left behind by processes whose PID is no longer alive.
 */
export function cleanupOrphanSkillBackups(parentDir, {
  skillName = "zy-mail",
  lockTimeoutMs = SKILL_HOST_LOCK_WAIT_MS,
  staleLockMs = SKILL_HOST_LOCK_STALE_MS,
} = {}) {
  if (!existsSync(parentDir)) {
    return { ok: true, parent: parentDir, removed: [], retained: [] };
  }
  const backupRoot = join(parentDir, ".zy-mail-backups", skillName);
  const reclaimLockName = `${SKILL_HOST_LOCK_FILENAME}.reclaim`;
  const staleLockPattern = new RegExp(
    `^${escapeForPattern(SKILL_HOST_LOCK_FILENAME)}(?:\\.reclaim)?\\.stale-(\\d+)(?:-[0-9a-fA-F]+)?$`,
    "u",
  );
  const hasBackupRoot = existsSync(backupRoot);
  const hasStaleLockTemp = (() => {
    try {
      return readdirSync(parentDir).some(
        (name) => name === reclaimLockName || staleLockPattern.test(name),
      );
    } catch {
      return false;
    }
  })();
  if (!hasBackupRoot && !hasStaleLockTemp) {
    return { ok: true, parent: parentDir, removed: [], retained: [] };
  }
  const syntheticHost = {
    id: "cleanup",
    parent: parentDir,
    path: join(parentDir, "skills", skillName),
  };
  try {
    return withSkillHostLock(syntheticHost, () => {
      const removed = [];
      const retained = [];
      if (existsSync(backupRoot)) {
        let backupEntries = null;
        try {
          if (lstatSync(backupRoot).isDirectory()) {
            backupEntries = readdirSync(backupRoot, { withFileTypes: true });
          }
        } catch (err) {
          if (err?.code !== "ENOTDIR" && err?.code !== "ENOENT") {
            throw err;
          }
        }
        if (backupEntries) {
          for (const entry of backupEntries) {
            const match = /^(?:staging-)?(\d+)-[0-9a-f]+$/u.exec(entry.name);
            if (!match) continue;
            const pid = Number(match[1]);
            const fullPath = join(backupRoot, entry.name);
            if (isPidDead(pid)) {
              rmSync(fullPath, { recursive: true, force: true });
              removed.push(fullPath);
            } else {
              retained.push(fullPath);
            }
          }
        }
      }
      for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
        if (entry.name === reclaimLockName) {
          const fullPath = join(parentDir, entry.name);
          const info = inspectLockFile(fullPath, staleLockMs);
          if (info.exists && info.stale && (info.pid === null || isPidDead(info.pid))) {
            try {
              removeEntrySafe(fullPath);
              removed.push(fullPath);
            } catch (unlinkError) {
              if (unlinkError?.code !== "ENOENT") {
                retained.push(fullPath);
              }
            }
          } else {
            retained.push(fullPath);
          }
          continue;
        }
        const match = staleLockPattern.exec(entry.name);
        if (!match) continue;
        const pid = Number(match[1]);
        const fullPath = join(parentDir, entry.name);
        if (isPidDead(pid)) {
          try {
            if (entry.isDirectory()) {
              rmSync(fullPath, { recursive: true, force: true });
            } else {
              unlinkSync(fullPath);
            }
            removed.push(fullPath);
          } catch (unlinkError) {
            if (unlinkError?.code !== "ENOENT") {
              retained.push(fullPath);
            }
          }
        } else {
          retained.push(fullPath);
        }
      }
      return { ok: true, parent: parentDir, removed, retained };
    }, { createParent: false, lockTimeoutMs, staleLockMs });
  } catch (error) {
    if (lockTimeoutMs <= 0 && error?.code === "SKILL_HOST_LOCKED") {
      return {
        ok: true,
        skipped: true,
        code: "SKILL_HOST_LOCKED",
        parent: parentDir,
        removed: [],
        retained: [],
      };
    }
    throw error;
  }
}

function hostPath(host) {
  const value = typeof host === "string" ? host : host?.path;
  if (!value || typeof value !== "string") throw new TypeError("Skill host path is required");
  return value;
}

function hostId(host) {
  return typeof host === "string" ? "custom" : host?.id || "custom";
}

const EXCLUDED_FILES = new Set([".DS_Store", "Thumbs.db"]);
const isExcludedFile = (name) => EXCLUDED_FILES.has(name) || name.startsWith("._");

export function hashSkillDirectory(root, { strict = false } = {}) {
  const result = {};
  const walk = (current, prefix = "") => {
    for (const entry of readdirSync(current)) {
      if (!strict && isExcludedFile(entry)) continue;
      const absolute = join(current, entry);
      const relative = prefix ? `${prefix}/${entry}` : entry;
      const stat = lstatSync(absolute);
      if (strict && (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory() ||
          stat.isFile() && stat.nlink !== 1)) throw new Error("SKILL_ARTIFACT_INVALID");
      if (isExcludedFile(entry)) continue;
      if (stat.isDirectory()) walk(absolute, relative);
      else result[relative] = createHash("sha256").update(readFileSync(absolute)).digest("hex");
    }
  };
  walk(root);
  return result;
}
const hashDirectory = hashSkillDirectory;

function linkTypeForPlatform(platform) {
  return platform === "win32" ? "junction" : "dir";
}

/**
 * Every installer-owned artifact lives under one host-private root. Skill hosts
 * index anything bundle-shaped inside their `skills/` directory, so the staging
 * copy, the rollback copy and the receipt must never sit next to the installed
 * skill.
 */
export function stateRootFor(host, target) {
  return join(hostParentFor(host, target), ".zy-mail-backups", basename(target));
}

function stagingPathFor(host, target) {
  return join(stateRootFor(host, target), `staging-${process.pid}-${randomBytes(5).toString("hex")}`, basename(target));
}

function backupPathFor(host, target) {
  return join(stateRootFor(host, target), `${process.pid}-${randomBytes(5).toString("hex")}`);
}

function receiptPathFor(host, target) {
  return join(stateRootFor(host, target), "receipt.json");
}

function writeReceipt(host, target, receipt) {
  const path = receiptPathFor(host, target);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/**
 * The entry profile a bundle declares for itself.
 *
 * Read from the artifact rather than asserted by the caller, because the two
 * can disagree and the artifact is what actually lands on disk. A bundle with
 * no declaration predates the split and is treated as the CLI profile, which
 * is the default entry and the one every existing install already is.
 */
export function readBundleProfile(bundlePath, { allowLegacyMcp = false } = {}) {
  const skillPath = join(bundlePath, "SKILL.md");
  if (!existsSync(skillPath)) return null;
  const declared = readSkillEntryProfile(readFileSync(skillPath, "utf8"));
  const value = declared?.toLowerCase() ?? "cli";
  // Historical installed copies can still declare the retired profile. Only
  // callers inspecting an existing copy may opt in; new bundles remain CLI-only.
  if (value !== "cli" && !(allowLegacyMcp && value === "mcp")) {
    throw new Error(`SKILL_PROFILE_INVALID: bundle declares unknown entry profile "${value}"`);
  }
  return value;
}

/** The profile currently installed at a host's target, if any. */
export function installedProfile(host) {
  const target = hostPath(host);
  if (!existsSync(join(target, "SKILL.md"))) return null;
  try {
    return readBundleProfile(target, { allowLegacyMcp: true });
  } catch {
    return null;
  }
}

/**
 * Whether a host already owns an exact, regular-file copy of this bundle.
 *
 * App startup calls the convergence entry on every launch. Comparing the
 * installed tree first keeps an already-current machine read-only: no staging
 * directory, rollback copy or receipt churn is needed just because the app was
 * opened again. Symlinks are deliberately not treated as current because the
 * installer owns independent copies for deployable hosts.
 */
export function skillBundleMatches({ host, bundlePath, profile = "cli" } = {}) {
  const target = hostPath(host);
  try {
    if (!lstatSync(target).isDirectory() || lstatSync(target).isSymbolicLink()) return false;
    if (readBundleProfile(target) !== profile) return false;
    return isDeepStrictEqual(hashSkillDirectory(target), hashSkillDirectory(bundlePath));
  } catch {
    return false;
  }
}

function escapeForPattern(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Move installer leftovers out of the host scan directory. Releases before
 * v1.9.1 kept rollback copies and receipts beside the skill, which makes the
 * host index them as extra skills. The move is reversible and deletes nothing.
 */
export function relocateLegacySkillArtifacts({ host } = {}) {
  const target = hostPath(host);
  const name = basename(target);
  const parent = dirname(target);
  const legacyDirectory = new RegExp(`^${escapeForPattern(name)}\\.(?:backup|staging)-\\d+-[0-9a-f]{6,}$`);
  const legacyReceipt = `${name}.receipt.json`;
  const stateRoot = stateRootFor(host, target);
  const moved = [];
  let entries;
  try {
    entries = readdirSync(parent, { withFileTypes: true });
  } catch {
    return { ok: true, host: hostId(host), state_root: stateRoot, moved };
  }
  for (const entry of entries) {
    const candidate = join(parent, entry.name);
    const isLegacyDirectory = entry.isDirectory()
      && legacyDirectory.test(entry.name)
      && existsSync(join(candidate, "SKILL.md"));
    if (!isLegacyDirectory && entry.name !== legacyReceipt) continue;
    const destination = join(stateRoot, "legacy", entry.name);
    try {
      mkdirSync(dirname(destination), { recursive: true });
      renameSync(candidate, destination);
      moved.push({ from: candidate, to: destination });
    } catch {
      // Leaving the entry in place keeps the next attempt cheap; nothing is destructive.
    }
  }
  return { ok: true, host: hostId(host), state_root: stateRoot, moved };
}

function isContainedBy(path, root) {
  const candidate = resolve(path);
  const directory = resolve(root);
  const remainder = relative(directory, candidate);
  return remainder !== "" && !remainder.startsWith("..") && !isAbsolute(remainder);
}

export function stageSkillBundle({ host, bundlePath, manifest = null, validate = true, routes = true, profile = "cli", stagedPath: requestedPath = null } = {}) {
  const target = hostPath(host);
  if (!bundlePath || !existsSync(join(bundlePath, "SKILL.md"))) throw new Error("SKILL_INSTALL_FAILED: bundled skill is missing");
  mkdirSync(dirname(target), { recursive: true });
  const stagedPath = requestedPath || stagingPathFor(host, target);
  if (requestedPath && (!isContainedBy(requestedPath, stateRootFor(host, target)) || lstatExists(requestedPath))) {
    throw new Error("SKILL_STAGE_PATH_INVALID");
  }
  mkdirSync(dirname(stagedPath), { recursive: true });
  try {
    cpSync(bundlePath, stagedPath, { recursive: true, errorOnExist: true });
    if (validate) validateSkillBundle(stagedPath, manifest, { routes, profile, requireDirectoryName: !requestedPath });
    return { ok: true, host: hostId(host), stagedPath, sha256: hashDirectory(stagedPath) };
  } catch (error) {
    rmSync(stagedPath, { recursive: true, force: true });
    removeEmptyStagingParent(host, target, stagedPath);
    throw error;
  }
}

function removeEmptyStagingParent(host, target, stagedPath) {
  const parent = dirname(stagedPath);
  if (dirname(parent) === stateRootFor(host, target) && /^staging-\d+-[0-9a-f]+$/u.test(basename(parent))) {
    try { rmdirSync(parent); } catch { /* Preserve any unexpected contents. */ }
  }
}

export function activateSkillBundle({
  host,
  stagedPath,
  platform = process.platform,
  lockTimeoutMs = SKILL_HOST_LOCK_WAIT_MS,
  staleLockMs = SKILL_HOST_LOCK_STALE_MS,
} = {}) {
  const target = hostPath(host);
  if (!stagedPath || !existsSync(stagedPath)) throw new Error("SKILL_INSTALL_FAILED: staged skill is missing");
  return withSkillHostLock(host, () => {
    const backupPath = backupPathFor(host, target);
    let previous = null;
    let published = false;
    mkdirSync(dirname(target), { recursive: true });
    try {
      if (existsSync(target) || lstatExists(target)) {
        const stat = lstatSync(target);
        if (stat.isSymbolicLink()) {
          previous = { type: "symlink", link: readlinkSafe(target), link_type: linkTypeForPlatform(platform) };
          unlinkSync(target);
        } else {
          previous = { type: "directory", backupPath };
          mkdirSync(dirname(backupPath), { recursive: true });
          renameSync(target, backupPath);
        }
      }
      renameSync(stagedPath, target);
      published = true;
      removeEmptyStagingParent(host, target, stagedPath);
      const receipt = {
        schema_version: 1,
        host: hostId(host),
        target,
        backup_path: previous?.type === "directory" ? backupPath : null,
        previous,
        activated_sha256: hashDirectory(target),
      };
      receipt.receipt_path = writeReceipt(host, target, receipt);
      return { ok: true, ...receipt };
    } catch (error) {
      rmSync(stagedPath, { recursive: true, force: true });
      removeEmptyStagingParent(host, target, stagedPath);
      if (published && (existsSync(target) || lstatExists(target))) rmSync(target, { recursive: true, force: true });
      if (previous?.type === "directory" && existsSync(backupPath)) renameSync(backupPath, target);
      if (previous?.type === "symlink" && previous.link) {
        symlinkSync(previous.link, target, previous.link_type || linkTypeForPlatform(platform));
      }
      throw error;
    }
  }, { createParent: true, lockTimeoutMs, staleLockMs });
}

function lstatExists(path) {
  try { lstatSync(path); return true; } catch { return false; }
}

function readlinkSafe(path) {
  return readlinkSync(path);
}

export function verifySkillBundle({ host, manifest = null, routes = true, profile = "cli" } = {}) {
  const target = hostPath(host);
  try {
    // Installed copies may predate standard metadata; staging enforces strict source validation.
    return { ok: true, host: hostId(host), ...validateSkillBundle(target, manifest, {
      frontmatter: "compatibility", routes, profile, requireDirectoryName: true,
    }) };
  } catch (error) {
    return { ok: false, host: hostId(host), code: error.code || "SKILL_BUNDLE_INVALID", error: error.message };
  }
}

export function rollbackSkillBundle({
  host,
  receipt,
  platform = process.platform,
  lockTimeoutMs = SKILL_HOST_LOCK_WAIT_MS,
  staleLockMs = SKILL_HOST_LOCK_STALE_MS,
} = {}) {
  const target = hostPath(host);
  if (!receipt || receipt.target !== target) return { ok: false, code: "SKILL_ROLLBACK_TARGET_MISMATCH" };
  try {
    return withSkillHostLock(host, () => {
      try {
        if (existsSync(target) || lstatExists(target)) rmSync(target, { recursive: true, force: true });
        if (receipt.previous?.type === "directory" && receipt.backup_path && existsSync(receipt.backup_path)) {
          renameSync(receipt.backup_path, target);
        } else if (receipt.previous?.type === "symlink" && receipt.previous.link) {
          mkdirSync(dirname(target), { recursive: true });
          if (receipt.backup_path && lstatExists(receipt.backup_path) && lstatSync(receipt.backup_path).isSymbolicLink()) {
            renameSync(receipt.backup_path, target);
          } else symlinkSync(receipt.previous.link, target, receipt.previous.link_type || linkTypeForPlatform(platform));
        }
        return { ok: true, host: hostId(host), target };
      } catch (error) {
        return { ok: false, host: hostId(host), target, code: "SKILL_ROLLBACK_FAILED", error: error?.message };
      }
    }, { createParent: false, lockTimeoutMs, staleLockMs });
  } catch (error) {
    return {
      ok: false,
      host: hostId(host),
      target,
      code: error?.code || "SKILL_ROLLBACK_FAILED",
      error: error?.message,
    };
  }
}

/** Remove a rollback copy after the enclosing installation transaction commits. */
export function finalizeSkillBundle({
  host,
  receipt,
  lockTimeoutMs = SKILL_HOST_LOCK_WAIT_MS,
  staleLockMs = SKILL_HOST_LOCK_STALE_MS,
} = {}) {
  const target = hostPath(host);
  if (!receipt || receipt.target !== target) return { ok: false, code: "SKILL_FINALIZE_TARGET_MISMATCH" };
  if (!["directory", "symlink"].includes(receipt.previous?.type) || !receipt.backup_path) {
    return { ok: true, host: hostId(host), target, removed: false };
  }

  const stateRoot = stateRootFor(host, target);
  if (!isContainedBy(receipt.backup_path, stateRoot)) {
    return { ok: false, code: "SKILL_FINALIZE_BACKUP_PATH_INVALID" };
  }
  try {
    return withSkillHostLock(host, () => {
      try {
        rmSync(receipt.backup_path, { recursive: true, force: true });
        return { ok: true, host: hostId(host), target, removed: true };
      } catch (error) {
        return { ok: false, host: hostId(host), target, code: "SKILL_FINALIZE_FAILED", error: error?.message };
      }
    }, { createParent: false, lockTimeoutMs, staleLockMs });
  } catch (error) {
    return {
      ok: false,
      host: hostId(host),
      target,
      code: error?.code || "SKILL_FINALIZE_FAILED",
      error: error?.message,
    };
  }
}

/**
 * Install one entry profile, transactionally.
 *
 * `profile` defaults to the CLI entry, which is the documented default and
 * what every install before the split already was. The bundle has to agree:
 * asking for the MCP profile while pointing at the CLI bundle is a mistake in
 * the command, not a preference to satisfy, and installing it anyway would
 * leave a host whose Skill does not match the entry it was configured for.
 *
 * Replacing a different supported profile requires an explicit switch. The
 * retired MCP profile is a historical source and is replaced by CLI during
 * installation. In either case the previous bundle is backed up before the
 * new one is published, and can be restored on failure.
 */
export function installSkillBundle({
  host,
  bundlePath,
  manifest = null,
  validate = true,
  routes = true,
  platform = process.platform,
  profile = "cli",
  replaceProfile = false,
  lockTimeoutMs = SKILL_HOST_LOCK_WAIT_MS,
  staleLockMs = SKILL_HOST_LOCK_STALE_MS,
} = {}) {
  if (profile !== "cli") {
    throw new Error(`SKILL_PROFILE_INVALID: this product installs only the cli profile, received ${String(profile)}`);
  }
  const declared = readBundleProfile(bundlePath);
  if (declared !== profile) {
    throw new Error(
      `SKILL_PROFILE_MISMATCH: requested the ${profile} profile but the bundle declares ${String(declared)}`,
    );
  }
  return withSkillHostLock(host, () => {
    const active = installedProfile(host);
    // Replacing the retired MCP copy is part of converging to the only supported
    // entry. The normal staging and rollback path still preserves the old copy.
    const retiringMcp = active === "mcp" && profile === "cli";
    if (active && active !== profile && !replaceProfile && !retiringMcp) {
      throw new Error(
        `SKILL_PROFILE_REPLACE_REFUSED: this host has the ${active} profile installed; `
        + `pass replaceProfile to switch it to ${profile}`,
      );
    }
    const relocated = relocateLegacySkillArtifacts({ host });
    const staged = stageSkillBundle({ host, bundlePath, manifest, validate, routes, profile });
    try {
      const receipt = activateSkillBundle({ host, stagedPath: staged.stagedPath, platform, lockTimeoutMs, staleLockMs });
      receipt.entry_profile = profile;
      receipt.replaced_profile = active;
      const verified = validate ? verifySkillBundle({ host, manifest, routes, profile }) : { ok: true, host: hostId(host), skipped: true };
      if (!verified.ok) {
        rollbackSkillBundle({ host, receipt, platform, lockTimeoutMs, staleLockMs });
        throw new Error(verified.error || "SKILL_VERIFY_FAILED");
      }
      // The receipt is the only durable record of which entry a host runs.
      // Writing it after activation keeps that record with the bundle it
      // describes, so a later verification can fail loudly rather than pass on
      // a Skill that was swapped underneath it.
      writeReceipt(host, hostPath(host), receipt);
      const onDisk = installedProfile(host);
      if (onDisk !== profile) {
        rollbackSkillBundle({ host, receipt, platform, lockTimeoutMs, staleLockMs });
        throw new Error(`SKILL_PROFILE_VERIFY_FAILED: host reports the ${String(onDisk)} profile after installing ${profile}`);
      }
      return {
        ok: true,
        host: hostId(host),
        entry_profile: profile,
        replaced_profile: active,
        receipt,
        verified,
        relocated_legacy: relocated.moved,
      };
    } catch (error) {
      rmSync(staged.stagedPath, { recursive: true, force: true });
      throw error;
    }
  }, { createParent: true, lockTimeoutMs, staleLockMs });
}
