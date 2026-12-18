/**
 * Standalone browser session manager for Coremail XT5.
 *
 * Single responsibility: open browser → login → handle 2FA → extract session → save to disk → close browser.
 * Returns { sid, cookieString } — nothing else.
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
import { createInterface } from "node:readline";
import { configuredEmail, configuredWebUrl, getPassword } from "./credentials.js";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

export { clearSession, loadSession, saveSession } from "./session-store.js";

const USER_DATA_DIR = paths.browserData;

/**
 * Run a browser task with a deadline, but do not release its outer resource
 * lock until timeout cleanup and the task's own finally blocks have settled.
 */
export async function runWithTimeoutAndCleanup(task, {
  timeoutMs = 30000,
  timeoutMessage = "Operation timed out",
  onTimeout = async () => {},
} = {}) {
  let timeoutTimer;
  let timedOut = false;
  let cleanupPromise = Promise.resolve();
  const taskPromise = Promise.resolve().then(task);
  taskPromise.catch(() => {});

  try {
    return await Promise.race([
      taskPromise,
      new Promise((_, reject) => {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          cleanupPromise = Promise.resolve().then(onTimeout).catch(() => {});
          reject(new Error(timeoutMessage));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeoutTimer);
    if (timedOut) {
      await cleanupPromise;
      await taskPromise.catch(() => {});
    }
  }
}

// ── Browser login ────────────────────────────────────────────

function ask(query) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(query, (ans) => { rl.close(); resolve(ans.trim()); }));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const DOWNLOAD_TERMINATION_GRACE_MS = 750;

function installerClosed(child) {
  return new Promise((resolve) => {
    child.on("error", () => {});
    child.once("close", resolve);
  });
}

function terminateInstallerGroup(pid, closed) {
  const send = (signal) => {
    try { process.kill(-pid, signal); return true; }
    catch { return false; }
  };
  // Playwright forks its downloader. Signal the whole group and give the CLI's
  // exit handlers time to release its cache lock before forcing termination.
  send("SIGTERM");
  return new Promise((resolve) => {
    const force = setTimeout(() => {
      send("SIGKILL");
      resolve();
    }, DOWNLOAD_TERMINATION_GRACE_MS);
    closed.then(() => {
      if (send(0)) return;
      clearTimeout(force);
      resolve();
    });
  });
}

async function terminateWindowsInstaller(child, closed) {
  const taskkill = async (force) => {
    const args = ["/PID", String(child.pid), "/T"];
    if (force) args.push("/F");
    try {
      const command = safeSpawn("taskkill.exe", args, {
        stdio: "ignore", windowsHide: true, timeout: DOWNLOAD_TERMINATION_GRACE_MS,
      });
      return await installerClosed(command) === 0;
    } catch { return false; }
  };
  if (await taskkill(false)) {
    let grace;
    const exited = await Promise.race([
      closed.then(() => true),
      new Promise((resolve) => { grace = setTimeout(() => resolve(false), DOWNLOAD_TERMINATION_GRACE_MS); }),
    ]);
    clearTimeout(grace);
    if (exited) return;
  }
  if (!await taskkill(true)) child.kill("SIGKILL");
}

async function runBrowserInstaller(command, args, options, signal) {
  signal.throwIfAborted();
  const child = safeSpawn(command, args, options);
  const closed = installerClosed(child);
  let termination;
  const abort = () => {
    if (!child.pid || termination) return;
    termination = options.detached ? terminateInstallerGroup(child.pid, closed) : terminateWindowsInstaller(child, closed);
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const code = await closed;
    await termination;
    signal.throwIfAborted();
    if (code !== 0) throw new Error("Chromium installer failed");
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function installPlaywrightBrowser({ quiet = false, timeoutMs = CHROMIUM_DOWNLOAD_TIMEOUT_MS, signal } = {}) {
  assertPlaywrightAllowed({ context: "installPlaywrightBrowser" });
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Chromium download cancelled"));
  const expire = () => controller.abort(new Error("Chromium download timed out"));
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  if (timeoutMs !== null && timeoutMs <= 0) expire();
  const timer = timeoutMs === null ? undefined : setTimeout(expire, timeoutMs);
  const installSignal = controller.signal;
  let temp;

  try {
    installSignal.throwIfAborted();
    if (!quiet) console.warn("[browser-session] Playwright browser executable is missing. Attempting to download Chromium automatically...");
    // The child can be killed while writing an archive. Keep its temporary
    // files in a directory owned by this invocation, independent of the cache.
    try { temp = await mkdtemp(join(tmpdir(), "zymail-chromium-download-")); }
    catch { throw new Error("Could not create temporary Chromium download storage"); }
    const options = {
      stdio: quiet ? "ignore" : "inherit",
      // Keep Playwright and its downloader together when cancellation or a
      // timeout can require stopping the whole process group.
      detached: process.platform !== "win32" && (timeoutMs !== null || Boolean(signal)),
      env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
    };

    try {
      const require = createRequire(import.meta.url);
      const playwrightCli = join(dirname(require.resolve("playwright-core/package.json")), "cli.js");
      if (!quiet) console.log("[browser-session] 正在下载 Chromium 认证浏览器组件。");
      await runBrowserInstaller(process.execPath, [playwrightCli, "install", "chromium", "--no-shell"], options, installSignal);
      if (!quiet) console.log("[browser-session] Chromium downloaded successfully via CLI.");
    } catch {
      installSignal.throwIfAborted();
      throw new Error("[browser-session] Chromium download failed. Re-run the Zy-Mail installer to repair the browser components.");
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

/**
 * Open browser, login to Coremail, handle 2FA if needed,
 * extract session (sid + cookies + auth), save to disk, close browser.
 *
 * Anti-zombie measures:
 *   - Overall timeout (default 30s) ensures browser can never hang indefinitely
 *   - finally { context.close() } guarantees browser process is killed on any exit path
 *   - Non-interactive mode throws immediately on 2FA instead of blocking on stdin
 *
 * @param {object} [options]
 * @param {boolean} [options.interactive=false] — if true, block on stdin for 2FA input
 * @param {number}  [options.timeoutMs=30000]   — overall login timeout
 * @returns {Promise<{sid: string, cookieString: string, auth: object|null}>}
 */
export async function refreshSession(options = {}) {
  const { interactive = false, timeoutMs = 30000 } = options;
  assertProductProfileAvailable();

  const handshake = getRuntimeHandshake();
  let authBroker = options.authBroker ?? handshake?.authBroker;
  if (!authBroker) {
    const attached = await (options.discoverDesktopAttachImpl ?? discoverDesktopAttach)();
    if (attached?.authBroker) authBroker = attached.authBroker;
  }
  if (authBroker) {
    const requestBroker = options.requestBrokerAuthImpl ?? requestBrokerAuth;
    const persistSession = options.persistAndVerifySessionImpl ?? persistAndVerifySession;
    const brokerResult = await requestBroker({
      mode: interactive ? "interactive" : "silent",
      accountHint: handshake?.canonicalAccountEmail || configuredEmail(),
      coremailUrl: configuredWebUrl(),
      reason: options.reason || "session_refresh",
      broker: authBroker,
      timeoutMs,
      signal: options.signal,
    });
    coremailBrowserCookieUrl(brokerResult.finalUrl);
    const canonicalEmail = handshake?.canonicalAccountEmail;
    if (canonicalEmail && brokerResult.extractedAccount
      && brokerResult.extractedAccount.toLowerCase() !== canonicalEmail.toLowerCase()) {
      const mismatch = new Error("AUTH_ACCOUNT_MISMATCH: 登录账号与当前企业身份不一致");
      mismatch.code = "AUTH_ACCOUNT_MISMATCH";
      throw mismatch;
    }
    const verifiedAccount = canonicalEmail || brokerResult.extractedAccount || configuredEmail();
    const persisted = await persistSession({
      sid: brokerResult.sid,
      cookieString: brokerResult.cookieString,
      auth: brokerResult.auth ?? null,
      ...(verifiedAccount ? { verified_account: verifiedAccount } : {}),
    }, { signal: options.signal });
    selectBrowserAuth();
    return persisted;
  }

  assertPlaywrightAllowed({ webmailUrl: configuredWebUrl(), context: "refreshSession" });
  console.log("[browser-session] Opening browser for login... (headless:" + config.browser.headless + ", interactive:" + interactive + ")");

  let chromium;
  try {
    const pw = await import("playwright-core");
    chromium = pw.chromium;
  } catch {
    throw new Error("[browser-session] Browser runtime is missing. Re-run the Zy-Mail installer to repair it.");
  }

  // Inner login logic — wrapped in timeout below to prevent zombie browser processes.
  // The browser context is created INSIDE doLogin (after the lock is acquired) so
  // that launchPersistentContext never runs on a profile another process is using.
  const timeoutMessage = "[browser-session] Login timed out after " + timeoutMs + "ms";
  let activeContext = null;
  let timeoutRequested = false;
  const browserDownload = new AbortController();
  const doLogin = async () => {
    const deadline = Date.now() + timeoutMs;
    const timeRemaining = (maxMs) => Math.max(1, Math.min(maxMs, deadline - Date.now()));
    const context = await launchAuthBrowser(chromium, USER_DATA_DIR, {
      headless: config.browser.headless,
      viewport: { width: config.browser.viewportWidth, height: config.browser.viewportHeight },
      slowMo: config.browser.slowMo,
    }, {
      signal: browserDownload.signal,
      launchTimeout: timeRemaining,
      download: () => installPlaywrightBrowser({
        signal: browserDownload.signal,
        timeoutMs: timeRemaining(CHROMIUM_DOWNLOAD_TIMEOUT_MS),
      }),
    });

    activeContext = context;
    try {
      if (timeoutRequested) throw new Error(timeoutMessage);
      const pages = context.pages();
      const page = pages.length > 0 ? pages[0] : await context.newPage();

      // Navigate to webmail
      await page.goto(configuredWebUrl(), { waitUntil: "domcontentloaded" });

      // Wait for a definitive state: login form (#fakePassword) OR already-authenticated (sid= in URL).
      // A persistent profile cookie can async-redirect to the authenticated URL; a single URL
      // snapshot after a fixed sleep is racy — the redirect can land mid-form-fill and make
      // #fakePassword vanish, timing out page.fill.
      await Promise.race([
        page.waitForSelector("#fakePassword", { state: "visible", timeout: 15000 }).catch(() => {}),
        page.waitForURL(/sid=/, { timeout: 15000 }).catch(() => {}),
      ]);

      if (page.url().includes("sid=")) {
        console.log("[browser-session] Already logged in (session cookie honored).");
      } else {
        console.log("[browser-session] Logging in...");
        const password = getPassword();
        await page.fill("#uid", configuredEmail());
        // Filling uid (or an async redirect) may auto-authenticate; re-check before password.
        if (page.url().includes("sid=")) {
          console.log("[browser-session] Auto-logged in during form interaction.");
        } else {
          await page.fill("#fakePassword", password);
          await sleep(300);
          try {
            await Promise.all([
              // 同 login.js：Coremail 多级跳转链会 abort 默认 "load"，改 "commit"
              page.waitForURL(/sid=/, { timeout: 30000, waitUntil: "commit" }),
              page.click("button.j-submit"),
            ]);
          } catch (error) {
            const recovered = await recoverLoginNavigation(page, error);
            console.log(`[browser-session] Navigation recovered at state: ${recovered.state}`);
          }
        }
        await sleep(2000);

        // Handle 2FA
        const sms = await page.$(".sms-verify-wrap:visible").catch(() => null);
        if (sms) {
          try {
            const trustBox = await page.$("input.j-authorize-device");
            if (trustBox && !(await trustBox.isChecked())) {
              await page.click("label.authorize-device-wrap, .authorize-device-wrap i.checkbox");
              console.log("[browser-session] Checked: trust this device");
            }
          } catch {}
          // After trusting (or if already trusted), Coremail may auto-redirect to an
          // authenticated session without requiring SMS. The ONLY reliable signal
          // that 2FA is satisfied is the SMS form disappearing from the DOM or the inbox loading.
          //
          // Do NOT use page.url().includes("sid="): the 2FA page itself carries
          // sid= (index.jsp?sid=...#verify), and waitForURL(/sid=/) above already
          // guarantees sid= is present the moment we reach this code — so that
          // check is a tautology that lets half-authenticated sessions through
          // (ISS-008).
          //
          // Wait for either the SMS form to hide, or the inbox page to load.
          // This handles slow redirection under headless mode on trusted devices.
          try {
            await Promise.race([
              page.waitForSelector(".sms-verify-wrap", { state: "hidden", timeout: 15000 }),
              page.waitForSelector("#mailList, .maillist-container, .main-content", { state: "visible", timeout: 15000 }),
            ]);
            console.log("[browser-session] Trusted device — session granted without SMS.");
          } catch {
            // SMS form still visible and inbox not loaded after 15s — Coremail genuinely requires the code.
            if (interactive) {
              console.log("[browser-session] >>> Enter SMS code in browser, then type 'done'. <<<");
              await ask("> ");
            } else {
              throw new Error("[browser-session] 2FA required but running non-interactively — run 'zy-mail login' to complete SMS verification and re-trust this device.");
            }
          }
        } else {
          console.log("[browser-session] No 2FA — device trusted.");
        }
      }

      // Extract sid from URL
      const url = page.url();
      coremailBrowserCookieUrl(url);
      const sidMatch = url.match(/sid=([^&#]+)/);
      if (!sidMatch) throw new Error("No sid found after login");
      let sid = sidMatch[1];

      // Navigate to inbox to ensure full state
      await page.goto(url.split("#")[0] + "#mail.list|{\"fid\":1}", { waitUntil: "networkidle" });
      await sleep(3000);

      // Re-extract sid after inbox navigation (sid may have been upgraded from temp to full)
      const finalUrl = page.url();
      const cookieUrl = coremailBrowserCookieUrl(finalUrl);
      const finalSidMatch = finalUrl.match(/sid=([^&#]+)/);
      if (finalSidMatch) {
        sid = finalSidMatch[1];
      }

      // Extract cookies
      const cookies = await page.context().cookies(cookieUrl);
      const cookieString = cookies.map(c => c.name + "=" + c.value).join("; ");

      // Extract localStorage auth token
      const account = configuredEmail();
      let auth = null;
      try {
        const authRaw = await page.evaluate(([email, origin]) => {
          if (location.origin !== origin) return null;
          return localStorage.getItem("Coremail.auth." + email);
        }, [account, new URL(finalUrl).origin]);
        auth = authRaw ? JSON.parse(authRaw) : null;
      } catch { console.warn("[browser-session] auth token extraction failed."); }

      const session = { sid, cookieString, auth, ...(auth && { verified_account: account }) };
      const persisted = await persistAndVerifySession(session);
      console.log("[browser-session] Session persisted and Coremail API verified.");
      return persisted;
    } finally {
      await context.close().catch(() => {});
      if (activeContext === context) activeContext = null;
      console.log("[browser-session] Browser closed.");
    }
  };

  // Acquire the cross-process browser-data lock BEFORE launching Chromium.
  // Multiple processes (login / keepalive / pipeline) sharing one persistent
  // profile directory would otherwise crash with a SingletonLock error.
  // The lock wait is capped at 30s even if timeoutMs is longer — a background
  // refresher shouldn't block for 10 minutes on an interactive login session.
  const lockTimeout = Math.min(timeoutMs, 30000);
  if (lockTimeout < timeoutMs) {
    console.log("[browser-session] Lock wait capped at " + lockTimeout + "ms (caller budget: " + timeoutMs + "ms).");
  }
  const got = await waitForLock(lockTimeout, "refreshSession");
  if (!got) {
    throw new Error(
      "[browser-session] Could not acquire browser-data lock within " + lockTimeout +
      "ms — another process is using the browser profile."
    );
  }

  try {
    return await runWithTimeoutAndCleanup(doLogin, {
      timeoutMs,
      timeoutMessage,
      onTimeout: () => {
        timeoutRequested = true;
        browserDownload.abort();
        if (activeContext) return activeContext.close().catch(() => {});
      },
    });
  } finally {
    releaseLock();
  }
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
