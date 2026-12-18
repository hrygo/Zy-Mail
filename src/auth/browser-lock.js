/**
 * Cross-process file lock for the shared browser-data directory.
 *
 * Problem: both browser-session.js (headless auto-refresh) and login.js
 * (interactive login) call chromium.launchPersistentContext on the SAME
 * ~/.zymail/browser-data directory. Chromium persistent profiles are
 * single-tenant — a SingletonLock prevents two processes from using the
 * directory concurrently. Without our own lock, the second caller crashes
 * with a profile-locked error.
 *
 * The existing _safeRefresh() mutex only works intra-process (each pipeline
 * script is a separate Node process). The keepalive PID lock only protects
 * keepalive from itself. This lock is the first mechanism that protects the
 * browser-data directory ACROSS all processes.
 *
 * Strategy: PID-based advisory lock file next to api-session.json.
 *   - acquire() succeeds atomically → caller owns the browser
 *   - Stale locks (holder process dead) are auto-reclaimed
 *   - waitFor() polls acquire() with backoff until acquired or timeout
 *
 * Lock file: ~/.zymail/data/browser.lock
 *   Content: <pid>\n<ISO-timestamp>
 *
 * Limitations:
 *   - Single-machine only. PID-based liveness is meaningless across machines
 *     (PIDs are not global). Do NOT place ZYMAIL_HOME on a network filesystem
 *     (NFS/SMB) — the lock cannot protect against concurrent access from
 *     different hosts. This is fine for zy-mail's single-user single-machine
 *     design.
 *   - If a process is SIGKILLed, its PID becomes dead and the next acquirer
 *     reclaims cleanly. If the PID is recycled to an unrelated process (very
 *     unlikely within a lock's lifetime on a dev machine), the lock appears
 *     held indefinitely — recover with `rm ~/.zymail/data/browser.lock`.
 *
 * Usage:
 *   import { withBrowserLock } from "./browser-lock.js";
 *   const result = await withBrowserLock(async () => {
 *     // ... launchPersistentContext, login, extract session ...
 *     return session;
 *   }, { label: "refreshSession" });
 */
import { existsSync, readFileSync, unlinkSync, openSync, closeSync, writeSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { paths } from "../paths.js";
import { isProcessAlive } from "../util.js";

const LOCK_FILE = resolve(dirname(paths.session), "browser.lock");

/**
 * Refuse to touch the operator's real lock when the test runner did not isolate HOME.
 *
 * `node --test test/<file>` sets NODE_TEST_CONTEXT but, unlike scripts/test-runner.js, leaves
 * HOME and ZYMAIL_HOME at the operator's real values. A test that writes this lock without
 * redirecting ZYMAIL_HOME therefore writes `~/.zymail/data/browser.lock`; the pid it records
 * (its own long-lived stub child, or any live pid it picks) stays alive, isStale() answers
 * "held", and login, keepalive and WebUI session refresh block until the file is deleted by
 * hand. Refusing here turns that silent corruption into an immediate, actionable failure.
 */
function assertIsolatedUnderTestRunner() {
  if (!process.env.NODE_TEST_CONTEXT) return;
  if (process.env.ZYMAIL_HOME !== undefined) return;
  throw new Error(
    "browser lock refuses the default ~/.zymail while running under the test runner: "
    + "set ZYMAIL_HOME to a temporary directory before importing src/paths.js",
  );
}


/** Read and parse lock file. Returns null if missing/malformed. */
function readLock() {
  if (!existsSync(LOCK_FILE)) return null;
  let raw;
  try {
    raw = readFileSync(LOCK_FILE, "utf-8").trim();
  } catch {
    return null;
  }
  const lines = raw.split("\n");
  const pid = parseInt(lines[0], 10);
  if (!pid || Number.isNaN(pid)) return null;
  const ts = lines[1] ? Date.parse(lines[1]) : NaN;
  return { pid, ts: Number.isNaN(ts) ? 0 : ts };
}

/**
 * Check whether the current lock holder is stale.
 *
 * A lock is stale ONLY if the holder process is dead. We deliberately do NOT
 * reclaim a lock based on age when the PID is alive — `zy-mail login`
 * legitimately holds the lock for up to 10 minutes while the user completes
 * 2FA, and reclaiming it mid-session would allow keepalive/pipeline to launch
 * a second browser on the same profile directory, reintroducing the exact
 * SingletonLock crash this module exists to prevent.
 *
 * If a process crashes without releasing (SIGKILL, power loss), its PID is
 * dead and the next acquirer reclaims. If PID recycling is suspected (very
 * unlikely on a single-user dev machine within the lock's lifetime), the user
 * can manually `rm ~/.zymail/data/browser.lock`.
 */
function isStale(info) {
  if (!info) return true;
  return !isProcessAlive(info.pid);
}

/**
 * Atomically create the lock file and write our PID+timestamp in one shot.
 *
 * Uses O_CREAT|O_EXCL ("wx" mode) for atomic creation, then writes the PID
 * via writeSync on the SAME fd BEFORE closing. This eliminates the empty-file
 * window that would exist if we opened, closed, then wrote separately — a
 * window where another process could see an empty (malformed) lock, unlink it,
 * and create its own, defeating the lock entirely.
 *
 * Returns true if we created and wrote the lock, false if it already existed.
 */
function tryCreateLock() {
  mkdirSync(dirname(LOCK_FILE), { recursive: true });
  try {
    const fd = openSync(LOCK_FILE, "wx");
    try {
      writeSync(fd, process.pid + "\n" + new Date().toISOString());
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e; // Permission errors etc. should surface
  }
}

/**
 * Try to acquire the lock without blocking.
 * @returns {boolean} true if acquired (or already owned by this process)
 */
export function acquireLock({ quiet = false } = {}) {
  assertIsolatedUnderTestRunner();
  const existing = readLock();

  // Already held by us — idempotent re-entry (shouldn't normally happen,
  // but avoids self-deadlock if withBrowserLock is nested).
  if (existing && existing.pid === process.pid) return true;

  // If held by a live process, we can't take it.
  if (existing && !isStale(existing)) return false;

  // Stale, malformed, or missing — clean up any leftover file, then create
  // atomically. If another process reclaimed between our readLock and now,
  // tryCreateLock returns false (EEXIST) and we correctly fail.
  if (existing) {
    try { unlinkSync(LOCK_FILE); }
    catch (e) { if (!quiet) console.warn("[browser-lock] stale lock unlink failed:", e.message); }
  } else if (existsSync(LOCK_FILE)) {
    // File exists but readLock returned null (malformed content) — remove it.
    try { unlinkSync(LOCK_FILE); }
    catch (e) { if (!quiet) console.warn("[browser-lock] malformed lock unlink failed:", e.message); }
  }

  return tryCreateLock();
}

/** Release the lock if we own it. Never throws. */
export function releaseLock() {
  const info = readLock();
  if (info && info.pid === process.pid) {
    try { unlinkSync(LOCK_FILE); } catch {}
  }
}

/**
 * Wait for the lock with polling until acquired or timeout.
 * @param {number} timeoutMs — total time to wait (default 30s)
 * @param {string} [label] — for log messages
 * @param {{quiet?: boolean}} [options] — suppress process diagnostics for machine callers
 * @returns {Promise<boolean>} true if acquired, false if timed out
 */
export async function waitForLock(timeoutMs = 30000, label = "browser", { quiet = false } = {}) {
  const start = Date.now();
  const pollInterval = 500;
  let firstAttempt = true;

  while (Date.now() - start < timeoutMs) {
    if (acquireLock({ quiet })) {
      if (!quiet && !firstAttempt) {
        console.log(`[browser-lock] ${label}: acquired after ${Date.now() - start}ms wait.`);
      }
      return true;
    }
    if (!quiet && firstAttempt) {
      console.log(`[browser-lock] ${label}: waiting for browser-data lock...`);
      firstAttempt = false;
    }
    await new Promise(r => setTimeout(r, pollInterval));
  }

  if (!quiet) {
    const info = readLock();
    console.warn(
      `[browser-lock] ${label}: timed out after ${timeoutMs}ms waiting for lock ` +
      `(held by pid=${info?.pid ?? "?"}).`
    );
  }
  return false;
}

/**
 * Run a function while holding the browser lock.
 * Guarantees releaseLock() on completion (success, error, or timeout).
 *
 * @param {() => Promise<T>} fn
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs=30000] — how long to wait for the lock
 * @param {string} [opts.label] — descriptive name for logs
 * @returns {Promise<T>}
 * @template T
 */
export async function withBrowserLock(fn, opts = {}) {
  const { timeoutMs = 30000, label = "browser" } = opts;

  const got = await waitForLock(timeoutMs, label);
  if (!got) {
    throw new Error(
      `[browser-lock] ${label}: could not acquire browser-data lock within ${timeoutMs}ms — ` +
      "another process (login/keepalive/pipeline) is using the browser profile. Retry shortly."
    );
  }

  try {
    return await fn();
  } finally {
    releaseLock();
  }
}
