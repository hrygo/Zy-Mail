#!/usr/bin/env node
/**
 * Session keepalive — ping + auto-refresh on expiry.
 *
 * 1. Load persisted session from disk
 * 2. Ping Coremail API (lightweight listMessages call)
 * 3. If alive → exit 0
 * 4. If expired → acquire lock → headless refresh → exit 0/1
 *
 * Anti-zombie measures:
 *   - PID-based lock file prevents overlapping refresh from consecutive runs
 *   - Stale lock (process dead or >2min old) is auto-reclaimed
 *   - refreshSession has its own 30s timeout + finally{context.close()}
 *
 * Runs every 60 seconds via OS scheduler (launchd / cron / Task Scheduler).
 *
 * Exit codes:
 *   0  session alive or successfully refreshed
 *   1  session expired and refresh failed
 */
import { loadSession } from "../../src/auth/browser-session.js";
import { withBrowserLock } from "../../src/auth/browser-lock.js";
import { pingSession } from "../../src/auth/session-health.js";
import { runKeepalive } from "../../src/auth/keepalive-runner.js";

/**
 * Attempt silent headless refresh.
 * @returns {Promise<boolean>} true on success
 */
async function tryRefresh() {
  try {
    return await withBrowserLock(async () => {
      const { refreshSession } = await import("../../src/auth/browser-session.js");
      const session = await refreshSession({ interactive: false, timeoutMs: 30000 });
      // Validate the fresh session — a half-authenticated SID (2FA incomplete,
      // ISS-008) would otherwise be silently persisted and mask the real failure.
      const health = await pingSession(session);
      if (!health.ok) {
        console.error(
          "[keepalive] Refreshed session failed validation (2FA likely incomplete) — " +
          "run 'zy-mail login' to complete verification (" + (health.code || health.reason) + "). " +
          "SID not treated as healthy."
        );
        return false;
      }
      console.log("[keepalive] Session refreshed silently (sid:" + session.sid.slice(0, 12) + "...)");
      return true;
    }, { timeoutMs: 2000, label: "keepalive-refresh" });
  } catch (e) {
    console.error("[keepalive] Refresh failed: " + e.message);
    return false;
  }
}

async function main() {
  const result = await runKeepalive({
    session: loadSession(),
    ping: pingSession,
    refresh: tryRefresh,
    verbose: process.env.ZYMAIL_KEEPALIVE_VERBOSE === "1",
  });
  if (result.exitCode !== 0) process.exit(1);
}

if (process.argv[1] && process.argv[1].includes("session-keepalive.js")) {
  main().catch(err => {
    console.error("[keepalive] ERROR:", err.message);
    process.exit(1);
  });
}
