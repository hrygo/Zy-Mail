/**
 * Cross-process lock for derived search-index maintenance.
 *
 * The lock serializes rebuild/disable operations only. Email reads and writes
 * continue to use the source table; a stale lock can be reclaimed when its PID
 * is no longer alive.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { paths } from "../paths.js";
import { isProcessAlive } from "../util.js";

export function createSearchIndexLock({
  lockPath = paths.searchIndexLock,
  processId = process.pid,
  isProcessAlive: processAlive = isProcessAlive,
  now = () => new Date().toISOString(),
  clock = () => Date.now(),
  staleLockTtlMs = 10 * 60 * 1000,
} = {}) {
  let ownershipDepth = 0;

  function readLock() {
    if (!existsSync(lockPath)) return null;
    let raw;
    try {
      raw = readFileSync(lockPath, "utf8").trim();
    } catch (error) {
      return { invalid: true, error };
    }
    const [pidText, timestamp] = raw.split("\n");
    const pid = Number.parseInt(pidText, 10);
    if (!Number.isInteger(pid) || pid <= 0) return { invalid: true };
    return { pid, timestamp: timestamp || null };
  }

  function tryCreate() {
    mkdirSync(dirname(lockPath), { recursive: true });
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, `${processId}\n${now()}\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
  }

  function removeStaleLock() {
    try {
      unlinkSync(lockPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  function isExpired(existing) {
    const timestamp = Date.parse(existing?.timestamp || "");
    return Number.isFinite(timestamp) && clock() - timestamp >= staleLockTtlMs;
  }

  function acquire({ label = "search index maintenance" } = {}) {
    const existing = readLock();
    if (existing?.pid === processId && ownershipDepth > 0) {
      ownershipDepth += 1;
      return true;
    }
    if (existing?.invalid) {
      throw new Error(`[search-index-lock] ${label}: malformed lock; refusing to continue`);
    }
    if (existing?.pid === processId && !isExpired(existing)) {
      throw new Error(`[search-index-lock] ${label}: another owner in this process still holds the lock`);
    }
    if (existing && existing.pid !== processId && processAlive(existing.pid)) {
      throw new Error(`[search-index-lock] ${label}: another process (pid=${existing.pid}) owns the lock`);
    }
    if (existing && !isExpired(existing)) {
      throw new Error(`[search-index-lock] ${label}: previous owner is gone but the lock TTL has not expired`);
    }
    if (existing) removeStaleLock();
    if (!tryCreate()) {
      throw new Error(`[search-index-lock] ${label}: lock acquisition raced with another process`);
    }
    ownershipDepth = 1;
    return true;
  }

  function release() {
    if (ownershipDepth <= 0) return;
    ownershipDepth -= 1;
    if (ownershipDepth !== 0) return;
    const current = readLock();
    if (current?.pid === processId) {
      try {
        unlinkSync(lockPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }

  function withLock(fn, options = {}) {
    acquire(options);
    try {
      const result = fn();
      if (result && typeof result.then === "function") {
        return Promise.resolve(result).finally(() => release());
      }
      release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }

  return {
    path: lockPath,
    acquire,
    release,
    withLock,
    isLocked() {
      const current = readLock();
      return Boolean(current?.invalid || (current && (processAlive(current.pid) || !isExpired(current))));
    },
  };
}

const defaultLock = createSearchIndexLock();

export function searchIndexLockPath() {
  return defaultLock.path;
}

export function acquireSearchIndexLock(options) {
  return defaultLock.acquire(options);
}

export function releaseSearchIndexLock() {
  return defaultLock.release();
}

export function withSearchIndexLock(fn, options) {
  return defaultLock.withLock(fn, options);
}

export function isSearchIndexLocked() {
  return defaultLock.isLocked();
}
