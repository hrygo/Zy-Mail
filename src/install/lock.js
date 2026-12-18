import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname } from "node:path";

import { isProcessAlive as defaultIsProcessAlive } from "../util.js";

function pathExists(path, fsOps) {
  try {
    fsOps.lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function readLock(lockPath, fsOps) {
  let raw;
  try {
    raw = fsOps.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return { malformed: true };
  }

  try {
    const value = JSON.parse(raw);
    if (!Number.isInteger(value?.pid) || value.pid <= 0 || typeof value.token !== "string" || !value.token) {
      return { malformed: true };
    }
    return {
      pid: value.pid,
      token: value.token,
      started_at: typeof value.started_at === "string" ? value.started_at : "",
    };
  } catch {
    return { malformed: true };
  }
}

function createLock(lockPath, { fsOps, pid, now, token }) {
  let fd;
  try {
    fd = fsOps.openSync(lockPath, "wx", 0o600);
    fsOps.writeSync(fd, JSON.stringify({
      pid,
      token,
      started_at: new Date(now()).toISOString(),
    }) + "\n");
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  } finally {
    if (fd !== undefined) fsOps.closeSync(fd);
  }
}

function quarantineStaleLock(lockPath, { fsOps, pid }) {
  if (!pathExists(lockPath, fsOps)) return true;
  const quarantinePath = `${lockPath}.stale-${pid}-${Date.now()}-${randomUUID()}`;
  try {
    // Rename first so a competing process cannot create a fresh lock while we
    // are deleting the stale one and then have its lock accidentally removed.
    fsOps.renameSync(lockPath, quarantinePath);
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    return false;
  }
  try { fsOps.unlinkSync(quarantinePath); } catch {
    // The active lock path is free; an unremoved quarantine is harmless and
    // can be cleaned up by a later maintenance pass.
  }
  return true;
}

/** Attempt to acquire the per-user installer lock without waiting. */
export function acquireInstallLock({
  lockPath,
  pid = process.pid,
  now = () => Date.now(),
  token = randomUUID(),
  isProcessAlive = defaultIsProcessAlive,
  fsOps = fs,
} = {}) {
  if (!lockPath) throw new TypeError("install lock path is required");
  fsOps.mkdirSync(dirname(lockPath), { recursive: true });

  const existing = readLock(lockPath, fsOps);
  if (existing && !existing.malformed && isProcessAlive(existing.pid)) {
    return { acquired: false, lockPath, holder: existing };
  }

  if (!quarantineStaleLock(lockPath, { fsOps, pid })) {
    return { acquired: false, lockPath, holder: existing };
  }

  if (!createLock(lockPath, { fsOps, pid, now, token })) {
    return { acquired: false, lockPath, holder: readLock(lockPath, fsOps) };
  }

  let released = false;
  return {
    acquired: true,
    lockPath,
    release() {
      if (released) return;
      released = true;
      const current = readLock(lockPath, fsOps);
      if (!current || current.malformed || current.pid !== pid || current.token !== token) return;
      try { fsOps.unlinkSync(lockPath); } catch (error) {
        if (error?.code !== "ENOENT") return;
      }
    },
  };
}

export async function withInstallLock(fn, {
  lockPath,
  timeoutMs = 30_000,
  pollIntervalMs = 250,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  label = "installer",
  ...lockOptions
} = {}) {
  if (!lockPath) return fn();

  const started = Date.now();
  while (true) {
    const lock = acquireInstallLock({ lockPath, ...lockOptions });
    if (lock.acquired) {
      try {
        return await fn();
      } finally {
        lock.release();
      }
    }

    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) {
      throw Object.assign(new Error(`INSTALL_IN_PROGRESS: another ${label} is active; retry after it finishes`),
        { code: "INSTALL_IN_PROGRESS" });
    }
    await sleep(Math.min(pollIntervalMs, timeoutMs - elapsed));
  }
}
