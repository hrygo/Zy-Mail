/**
 * Cross-process maintenance locks.
 *
 * There are two of them, and the difference matters.
 *
 * `thread-maintenance.lock` guards SQLite email writes. Thread migration holds
 * it from its initial snapshot through the final integrity check, and capture
 * paths acquire it around their short write transaction, so a migration cannot
 * race a WebUI/pipeline email upsert.
 *
 * `migration-maintenance.lock` is the unified gate the offline migration adds.
 * The email lock never covered knowledge, resources, drafts or the projection
 * worker, so "the mail lock is free" was never the same claim as "nothing is
 * writing". Install-time and migration-time operations that touch any of those
 * roots hold this gate, and every knowledge/resource writer refuses while it is
 * held. Keeping them separate means an email write is not blocked for the
 * whole of a migration that only reads mail, while a migration still has a
 * single place to say "stop writing knowledge".
 *
 * Both locks are deliberately PID based because Zy-Mail is a single-machine
 * local application; stale locks are reclaimed only when a new owner is
 * acquired.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { paths } from "../paths.js";
import { isProcessAlive } from "../util.js";

const WAIT_BUF = new SharedArrayBuffer(4);
const WAIT_INT = new Int32Array(WAIT_BUF);

function waitSync(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(WAIT_INT, 0, 0, ms);
  } catch {
    const start = Date.now();
    while (Date.now() - start < ms) { /* busy-wait fallback */ }
  }
}

/**
 * One lock file, one owner, fail closed.
 *
 * Re-entrancy is per process and per lock: a nested acquire increments a depth
 * counter so the inner release does not drop a lock the outer frame still
 * holds.
 */
function createFileLock(lockFile, { name, owner = null }) {
  let ownershipDepth = 0;

  function lockRecord(pid) {
    return `${pid}\n${new Date().toISOString()}\n${owner ? `${JSON.stringify(owner)}\n` : ""}`;
  }

  function readLock() {
    if (!existsSync(lockFile)) return null;
    let raw;
    try {
      raw = readFileSync(lockFile, "utf8").trim();
    } catch (error) {
      return { invalid: true, error };
    }
    const lines = raw.split("\n");
    const [pidText, timestamp] = lines;
    if (owner) {
      try {
        if (lines.length !== 3 || !/^[1-9]\d*$/.test(pidText) ||
            !isDeepStrictEqual(JSON.parse(lines[2]), owner)) return { invalid: true };
      } catch { return { invalid: true }; }
    }
    const pid = Number.parseInt(pidText, 10);
    if (!Number.isInteger(pid) || pid <= 0) return { invalid: true };
    return { pid, timestamp: timestamp || null };
  }

  function tryCreate() {
    mkdirSync(dirname(lockFile), { recursive: true });
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try {
        writeSync(fd, lockRecord(process.pid));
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
      unlinkSync(lockFile);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  function acquire({ label = name, retry = 0, retryDelayMs = 50 } = {}) {
    let remaining = retry;
    for (;;) {
      const existing = readLock();
      if (existing?.pid === process.pid) {
        ownershipDepth += 1;
        return true;
      }
      if (existing?.invalid) {
        throw new Error(`[maintenance-lock] ${label}: malformed lock at ${lockFile}; inspect it before retrying`);
      }
      if (existing && isProcessAlive(existing.pid)) {
        if (remaining > 0) {
          remaining -= 1;
          waitSync(retryDelayMs);
          continue;
        }
        throw new Error(`[maintenance-lock] ${label}: another process (pid=${existing.pid}) owns ${lockFile}`);
      }
      if (existing) removeStaleLock();
      if (!tryCreate()) {
        if (remaining > 0) {
          remaining -= 1;
          waitSync(retryDelayMs);
          continue;
        }
        throw new Error(`[maintenance-lock] ${label}: lock acquisition raced with another process`);
      }
      ownershipDepth = 1;
      return true;
    }
  }

  function release() {
    if (ownershipDepth <= 0) return;
    ownershipDepth -= 1;
    if (ownershipDepth !== 0) return;
    const current = readLock();
    if (current?.pid === process.pid) {
      try { unlinkSync(lockFile); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }

  /**
   * Move an existing lock to another live process without creating an unlocked
   * window. The replacement inode is prepared beside the lock and published by
   * rename, so contenders observe either the old owner or the new owner.
   */
  function transfer({ fromPid, toPid, label = name } = {}) {
    if (!Number.isInteger(fromPid) || fromPid <= 0 || !Number.isInteger(toPid) || toPid <= 0) {
      throw new Error(`[maintenance-lock] ${label}: lock transfer needs valid process IDs`);
    }
    const existing = readLock();
    if (existing?.invalid) {
      throw new Error(`[maintenance-lock] ${label}: malformed lock at ${lockFile}; refusing ownership transfer`);
    }
    if (existing?.pid !== fromPid) {
      throw new Error(`[maintenance-lock] ${label}: expected pid=${fromPid} to own ${lockFile}`);
    }
    const temporary = `${lockFile}.${process.pid}.${randomUUID()}.transfer`;
    try {
      writeFileSync(temporary, lockRecord(toPid), { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
      renameSync(temporary, lockFile);
    } finally {
      try { rmSync(temporary, { force: true }); } catch { /* the rename publishes the lock */ }
    }
    const transferred = readLock();
    if (transferred?.invalid || transferred?.pid !== toPid) {
      throw new Error(`[maintenance-lock] ${label}: ownership transfer to pid=${toPid} did not persist`);
    }
    if (fromPid === process.pid && toPid !== process.pid) ownershipDepth = 0;
    if (toPid === process.pid) ownershipDepth = Math.max(1, ownershipDepth);
    return true;
  }

  /** Reclaim a dead owner's lock, or restore the in-process depth after a child returns it. */
  function reclaim({ label = name, retry = 3, retryDelayMs = 50 } = {}) {
    let remaining = retry;
    for (;;) {
      const existing = readLock();
      if (existing?.invalid) {
        throw new Error(`[maintenance-lock] ${label}: malformed lock at ${lockFile}; refusing ownership reclaim`);
      }
      if (existing?.pid === process.pid) {
        ownershipDepth = Math.max(1, ownershipDepth);
        return true;
      }
      if (existing && isProcessAlive(existing.pid)) {
        throw new Error(`[maintenance-lock] ${label}: another process (pid=${existing.pid}) owns ${lockFile}`);
      }
      if (existing) removeStaleLock();
      if (tryCreate()) {
        ownershipDepth = 1;
        return true;
      }
      if (remaining <= 0) {
        throw new Error(`[maintenance-lock] ${label}: lock reclaim raced with another process`);
      }
      remaining -= 1;
      waitSync(retryDelayMs);
    }
  }

  function assertClear({ label = name } = {}) {
    const existing = readLock();
    if (existing?.invalid) {
      throw new Error(`[maintenance-lock] ${label}: malformed lock at ${lockFile}; refusing to write`);
    }
    if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
      throw new Error(`[maintenance-lock] ${label}: maintenance is in progress (pid=${existing.pid})`);
    }
    return true;
  }

  function isLocked() {
    const existing = readLock();
    return Boolean(existing?.invalid || (existing && isProcessAlive(existing.pid)));
  }

  return Object.freeze({ path: lockFile, acquire, release, transfer, reclaim, assertClear, isLocked, read: readLock });
}

const THREAD_LOCK_FILE = resolve(paths.data, "thread-maintenance.lock");
const GATE_LOCK_FILE = resolve(paths.data, "migration-maintenance.lock");

const threadLock = createFileLock(THREAD_LOCK_FILE, { name: "maintenance" });
const migrationGate = createFileLock(GATE_LOCK_FILE, { name: "migration-gate" });

export function maintenanceLockPath() {
  return threadLock.path;
}

export function isPersistentDatabase(db) {
  return db?.path !== ":memory:";
}

/** Acquire the email-write lock. */
export function acquireMaintenanceLock(options = {}) {
  return threadLock.acquire(options);
}

export function releaseMaintenanceLock() {
  return threadLock.release();
}

export function readMaintenanceLock() {
  return threadLock.read();
}

/** Fail closed for a caller that is about to write mail data. */
export function assertNoMaintenanceLock({ label = "email write" } = {}) {
  return threadLock.assertClear({ label });
}

export function isMaintenanceLocked() {
  return threadLock.isLocked();
}

export function maintenanceGatePath() {
  return migrationGate.path;
}

/**
 * Acquire the unified maintenance gate: knowledge, resources, drafts, contexts
 * and situations stop accepting writes while this is held.
 */
export function acquireMaintenanceGate(options = {}) {
  return migrationGate.acquire(options);
}

export function releaseMaintenanceGate() {
  return migrationGate.release();
}

/** Fail closed for a caller that is about to write knowledge or a resource. */
export function assertNoMaintenanceGate({ label = "knowledge write" } = {}) {
  return migrationGate.assertClear({ label });
}

export function isMaintenanceGateHeld() {
  return migrationGate.isLocked();
}

export function readMaintenanceGate() {
  return migrationGate.read();
}

/**
 * Transfer both migration locks to another process as one fail-closed handoff.
 * If the second transfer fails, the first is rolled back before the caller
 * continues, so no writer believes only half of the migration gate moved.
 */
export function transferMaintenanceLocks({ fromPid, toPid } = {}) {
  const locks = [threadLock, migrationGate];
  const transferred = [];
  try {
    for (const lock of locks) {
      lock.transfer({ fromPid, toPid });
      transferred.push(lock);
    }
    return true;
  } catch (error) {
    for (const lock of transferred.reverse()) {
      try { lock.transfer({ fromPid: toPid, toPid: fromPid }); } catch { /* preserve the original failure */ }
    }
    throw error;
  }
}

export { createFileLock };
