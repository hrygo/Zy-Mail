/**
 * Standalone browser session manager for Coremail XT5 (legacy-compatible
 * entry point).
 *
 * The session lifecycle is now split by SRP:
 *   - domain/auth/session.js        — pure session validity/ownership rules
 *   - application/auth/session-refresh.js — silent refresh orchestration
 *   - application/auth/session-import.js  — verified session import
 *   - infrastructure/desktop-ipc/** — DesktopIpcAuthBroker (preferred)
 *   - infrastructure/headless-compat/playwright-browser.js — the ONLY
 *     Playwright fallback adapter, injected lazily and never imported by the
 *     desktop Sidecar runtime path.
 *
 * Session state is persisted to ZYMAIL_HOME/data/api-session.json.
 *
 * Usage (programmatic):
 *   import { refreshSession } from './browser-session.js';
 *   const { sid, cookieString } = await refreshSession();
 *
 * Usage (CLI):
 *   node src/auth/browser-session.js
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { configuredEmail, configuredWebUrl, getPassword } from "./credentials.js";
import { paths } from "../paths.js";
import { config } from "../config.js";
import { waitForLock, releaseLock } from "./browser-lock.js";
import { CHROMIUM_DOWNLOAD_TIMEOUT_MS, launchAuthBrowser } from "./browser-runtime.js";
import { recoverLoginNavigation } from "./login-state.js";
import { coremailBrowserCookieUrl, persistAndVerifySession } from "./session-verification.js";
import { requestBrokerAuth } from "./auth-broker-client.js";
import { discoverDesktopAttach } from "./desktop-attach.js";
import { getRuntimeHandshake } from "./runtime-handshake.js";
import { selectBrowserAuth } from "./mode.js";
import { safeSpawn } from "../install/process.js";
import { assertProductProfileAvailable } from "../product-profile.js";
import { assertPlaywrightAllowed } from "./desktop-browser-guard.js";
import { createSessionRefreshUseCase } from "../application/auth/session-refresh.js";
import { runWithTimeoutAndCleanup } from "../infrastructure/headless-compat/cleanup.js";
import {
  installPlaywrightBrowser as installPlaywrightBrowserCompat,
  refreshSessionWithPlaywright,
} from "../infrastructure/headless-compat/playwright-browser.js";

export { clearSession, loadSession, saveSession } from "./session-store.js";
export { runWithTimeoutAndCleanup };

const requireFromHere = createRequire(import.meta.url);
const resolvePlaywrightCli = () => join(dirname(requireFromHere.resolve("playwright-core/package.json")), "cli.js");

function installDeps() {
  return { assertPlaywrightAllowed, safeSpawn, resolvePlaywrightCli, CHROMIUM_DOWNLOAD_TIMEOUT_MS };
}

/**
 * Install the Chromium runtime used by the Playwright compatibility adapter.
 * The legacy signature is kept; collaborators are resolved in this facade so
 * the timeout tests can pin the module-loader boundary here.
 */
export function installPlaywrightBrowser(options = {}) {
  return installPlaywrightBrowserCompat(options, installDeps());
}

const compatDeps = {
  config,
  paths,
  configuredEmail,
  configuredWebUrl,
  getPassword,
  waitForLock,
  releaseLock,
  launchAuthBrowser,
  CHROMIUM_DOWNLOAD_TIMEOUT_MS,
  recoverLoginNavigation,
  coremailBrowserCookieUrl,
  persistAndVerifySession,
  selectBrowserAuth,
  assertPlaywrightAllowed,
  installPlaywrightBrowser: (options) => installPlaywrightBrowserCompat(options, installDeps()),
  importPlaywright: () => import("playwright-core"),
};

const refreshSessionUseCase = createSessionRefreshUseCase({
  getRuntimeHandshake,
  discoverDesktopAttach,
  requestBrokerAuth,
  persistAndVerifySession,
  coremailBrowserCookieUrl,
  configuredEmail,
  configuredWebUrl,
  selectBrowserAuth,
  assertProductProfileAvailable,
  assertPlaywrightAllowed,
  refreshWithPlaywright: (options) => refreshSessionWithPlaywright(options, compatDeps),
});

/**
 * Ensure a usable Coremail session: prefer the desktop AuthBroker (handshake or
 * instance-lock v2 discovery); otherwise fall back to the isolated Playwright
 * compatibility adapter.
 */
export async function refreshSession(options = {}) {
  return refreshSessionUseCase(options);
}

// ── CLI mode ─────────────────────────────────────────────────
// Run standalone: node src/auth/browser-session.js
if (process.argv[1] && process.argv[1].includes("browser-session.js")) {
  try {
    await refreshSession({ interactive: true, timeoutMs: 600000 });
    console.log("Session saved.");
  } catch (e) {
    console.error(e.message || e);
    process.exit(1);
  }
}
