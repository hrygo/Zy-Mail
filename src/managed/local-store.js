import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { assertWindowsStoreAccess } from "../install/store-location.js";
import { createLeaseState, managedError } from "./lease.js";
import { pathInput, PROTOCOL, SHARED_PROTOCOL } from "./protocol.js";

export function trustedPath(path, { directory = false, privateDirectory = false, missing = false } = {}) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (missing && error.code === "ENOENT") return null;
    throw managedError("MANAGED_PATH_UNSAFE", "A Coremail path is missing or inaccessible");
  }
  const uid = process.getuid?.();
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || stat.isSymbolicLink()
    || (uid !== undefined && (stat.uid !== uid || (stat.mode & (privateDirectory ? 0o077 : 0o022)) !== 0))) {
    throw managedError("MANAGED_PATH_UNSAFE", "Coremail requires an owned path with private write access");
  }
  return stat;
}

export function readManagedFile(path, limit = 64 * 1024) {
  const stat = trustedPath(path);
  if (stat.size > limit) throw managedError("MANAGED_PACKAGE_INVALID", "A Coremail material exceeds its size limit");
  const bytes = readFileSync(path);
  if (bytes.length > limit) throw managedError("MANAGED_PACKAGE_INVALID", "A Coremail material exceeds its size limit");
  return bytes;
}

export function managedRoot(home, protocol = PROTOCOL) {
  if (protocol !== PROTOCOL && protocol !== SHARED_PROTOCOL) throw new TypeError("Unknown managed storage protocol");
  if (!pathInput(home)) throw managedError("MANAGED_PATH_UNSAFE", "Coremail requires an explicit DSH home");
  const base = resolve(home);
  trustedPath(base, { directory: true });
  const windows = process.platform === "win32";
  const actual = realpathSync(base);
  if (windows ? !/^[A-Z]:\\/iu.test(base) || actual.toLowerCase() !== base.toLowerCase() : actual !== base) {
    throw managedError("MANAGED_PATH_UNSAFE", "Coremail requires a canonical DSH home");
  }
  const root = join(base, protocol);
  trustedPath(root, { directory: true, privateDirectory: true, missing: true });
  if (windows) {
    try { assertWindowsStoreAccess([base, root]); }
    catch (error) { throw managedError("MANAGED_PATH_UNSAFE", error.message); }
  }
  return root;
}

export function privateDirectory(path) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  trustedPath(path, { directory: true, privateDirectory: true });
  return path;
}

export function useLeaseState(root, options, operation) {
  return useStoredState(root, { ...options, file: "leases.sqlite3", initial: createLeaseState }, operation);
}

export function useStoredState(root, { write = false, file, initial }, operation) {
  const filename = join(root, file);
  const exists = trustedPath(filename, { missing: true });
  if (!write && !exists) return operation(initial());
  const db = new DatabaseSync(filename, { readOnly: !write });
  try {
    db.exec("PRAGMA busy_timeout = 300");
    if (write) {
      db.exec("BEGIN IMMEDIATE");
      db.exec("CREATE TABLE IF NOT EXISTS managed_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), content TEXT NOT NULL)");
    } else {
      const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'managed_state'").get();
      if (!table) return operation(initial());
    }
    const row = db.prepare("SELECT content FROM managed_state WHERE singleton = 1").get();
    const state = row ? JSON.parse(row.content) : initial();
    const result = operation(state);
    if (write) {
      db.prepare("INSERT OR REPLACE INTO managed_state (singleton, content) VALUES (1, ?)").run(JSON.stringify(state));
      db.exec("COMMIT");
    }
    return result;
  } finally {
    // close rolls back changes when a validation or write fails before COMMIT.
    db.close();
  }
}

/** Retry a single state transaction only after SQLite has rolled it back. */
export async function waitForManagedState(operation, signal) {
  while (true) {
    signal.throwIfAborted();
    try { return operation(); }
    catch (error) {
      if (error?.code !== "ERR_SQLITE_ERROR" || error.errcode !== 5) throw error;
      await delay(25, undefined, { signal });
    }
  }
}

/** A process-held SQLite file lock fences even a suspended or unresponsive worker. */
export function acquireWorkerLock(root) {
  const filename = join(root, "worker.sqlite3");
  trustedPath(filename, { missing: true });
  const db = new DatabaseSync(filename);
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if (error.errcode === 5) return null;
    throw error;
  }
  return () => db.close();
}

export function processGone(pid) {
  if (pid === null) return true;
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  // A container PID 1 may retain an already-exited child in the process table.
  if (process.platform !== "linux") return false;
  try { return /\) [ZXx] /u.test(readFileSync(`/proc/${pid}/stat`, "utf8")); }
  catch (error) { return error.code === "ENOENT"; }
}
