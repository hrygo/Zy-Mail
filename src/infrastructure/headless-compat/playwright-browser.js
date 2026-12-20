/**
 * Isolated headless-compatibility adapter: the ONLY place in the auth chain
 * that knows about Playwright.
 *
 * Desktop Sidecar never imports this module statically and never calls it at
 * runtime (the browser fallback is reached only when no desktop AuthBroker is
 * attached AND ZYMAIL_DISABLE_PLAYWRIGHT is not set). Every collaborator is
 * injected by the legacy `src/auth/{browser-session,login}.js` facades so this
 * module imports only Node built-ins.
 */
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createAuthError } from "../../domain/auth/errors.js";

const BROWSER_LOGIN_WAIT_MS = 300_000;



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

async function terminateWindowsInstaller(child, closed, safeSpawn) {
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

async function runBrowserInstaller(command, args, options, signal, safeSpawn) {
  signal.throwIfAborted();
  const child = safeSpawn(command, args, options);
  const closed = installerClosed(child);
  let termination;
  const abort = () => {
    if (!child.pid || termination) return;
    termination = options.detached ? terminateInstallerGroup(child.pid, closed) : terminateWindowsInstaller(child, closed, safeSpawn);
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

/**
 * Download the Playwright Chromium runtime used by the headless compatibility
 * adapter. All legacy collaborators (permission guard, spawn, pinned CLI path)
 * are injected so the adapter stays in the infrastructure layer.
 */
export async function installPlaywrightBrowser(options = {}, deps = {}) {
  const { quiet = false, signal } = options;
  const timeoutMs = options.timeoutMs ?? deps.CHROMIUM_DOWNLOAD_TIMEOUT_MS;
  const { assertPlaywrightAllowed, safeSpawn, resolvePlaywrightCli } = deps;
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
      const playwrightCli = resolvePlaywrightCli();
      if (!quiet) console.log("[browser-session] 正在下载 Chromium 认证浏览器组件。");
      await runBrowserInstaller(process.execPath, [playwrightCli, "install", "chromium", "--no-shell"], options, installSignal, safeSpawn);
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

export async function refreshSessionWithPlaywright(options = {}, deps = {}) {
  const { interactive = false, timeoutMs = 30000 } = options;
  const { config, paths, configuredEmail, configuredWebUrl, getPassword, waitForLock, releaseLock,
    launchAuthBrowser, CHROMIUM_DOWNLOAD_TIMEOUT_MS, recoverLoginNavigation, coremailBrowserCookieUrl,
    persistAndVerifySession, installPlaywrightBrowser, importPlaywright, assertPlaywrightAllowed } = deps;
  const USER_DATA_DIR = paths.browserData;

  assertPlaywrightAllowed({ webmailUrl: configuredWebUrl(), context: "refreshSession" });
  console.log("[browser-session] Opening browser for login... (headless:" + config.browser.headless + ", interactive:" + interactive + ")");

  let chromium;
  try {
    const pw = await importPlaywright();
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



// ── Interactive login (Playwright compatibility path) ─────────
function ask(query, { page, context } = {}) {
  const createLoginError = createAuthError;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const watchers = [page, context].filter((target, index, list) => target && list.indexOf(target) === index);
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      for (const target of watchers) target.off?.("close", onBrowserClose);
      rl.removeListener("close", onInputClose);
      rl.close();
    };
    const resolveAnswer = (answer) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(String(answer ?? "").trim());
    };
    const rejectInput = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onBrowserClose = () => rejectInput(
      createLoginError("AUTH_BROWSER_CLOSED", "认证浏览器已关闭，Session 尚未完成验证。"),
    );
    const onInputClose = () => rejectInput(
      createLoginError("AUTH_INPUT_CLOSED", "终端输入已关闭，2FA 尚未确认。"),
    );
    for (const target of watchers) target.on?.("close", onBrowserClose);
    rl.once("close", onInputClose);
    try {
      if (typeof page?.isClosed === "function" && page.isClosed()) {
        rejectInput(createLoginError("AUTH_BROWSER_CLOSED", "认证浏览器已关闭，Session 尚未完成验证。"));
        return;
      }
    } catch {
      rejectInput(createLoginError("AUTH_BROWSER_CLOSED", "认证浏览器已关闭，Session 尚未完成验证。"));
      return;
    }
    try {
      rl.question(query, resolveAnswer);
    } catch (error) {
      rejectInput(createLoginError("AUTH_INPUT_CLOSED", error.message || "终端输入不可用。"));
    }
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * Extract session (sid + cookies + auth) from the current page state and
 * persist it so that the next keepalive/pipeline can use it immediately —
 * without waiting for an auto-refresh to discover and save it.
 *
 * login.js historically only returned the browser context to the caller and
 * never persisted the session. This meant the first pipeline run after a
 * manual `zy-mail login` would still see a stale api-session.json and trigger
 * another browser refresh (and potentially another SMS). Persisting here
 * closes that gap.
 */
async function persistSessionFromPage(page, logger = console, signal, deps = {}) {
  const { detectLoginState, coremailBrowserCookieUrl, configuredEmail, persistAndVerifySession, loginSuccessLines } = deps;
  const createLoginError = createAuthError;
  if (typeof page?.isClosed === "function" && page.isClosed()) {
    throw createLoginError("AUTH_BROWSER_CLOSED", "认证浏览器已关闭，Session 尚未完成验证。");
  }
  const state = await detectLoginState(page);
  if (typeof page?.isClosed === "function" && page.isClosed()) {
    throw createLoginError("AUTH_BROWSER_CLOSED", "认证浏览器已关闭，Session 尚未完成验证。");
  }
  if (state.state !== "authenticated") {
    throw createLoginError("AUTH_2FA_NOT_CONFIRMED", "Coremail 页面尚未进入已认证状态。");
  }

  const url = state.url || page.url();
  const cookieUrl = coremailBrowserCookieUrl(url);
  const sidMatch = url.match(/sid=([^&#]+)/);
  if (!sidMatch) {
    throw createLoginError("AUTH_SESSION_INVALID", "认证页面没有可用的 Session 标识。");
  }
  const sid = sidMatch[1];

  let cookies;
  try {
    cookies = await page.context().cookies(cookieUrl);
  } catch {
    throw createLoginError("AUTH_BROWSER_CLOSED", "认证浏览器已关闭。");
  }
  const cookieString = cookies.map(c => c.name + "=" + c.value).join("; ");
  if (!cookieString) {
    throw createLoginError("AUTH_SESSION_INVALID", "认证页面没有可用的 Session Cookie。");
  }

  const account = configuredEmail();
  let auth = null;
  try {
    const authRaw = await page.evaluate(([email, origin]) => {
      if (location.origin !== origin) return null;
      return localStorage.getItem("Coremail.auth." + email);
    }, [account, new URL(url).origin]);
    auth = authRaw ? JSON.parse(authRaw) : null;
  } catch {
    logger.warn("[login] auth token extraction failed.");
  }

  const [, verifyingLine, savedLine, apiVerifiedLine] = loginSuccessLines();
  logger.log(verifyingLine);
  const persisted = await persistAndVerifySession({ sid, cookieString, auth, ...(auth && { verified_account: account }) }, { signal });
  logger.log(savedLine);
  logger.log(apiVerifiedLine);
  return persisted;
}

async function waitForBrowserOnlyLogin(page, runDeadline, deps = {}) {
  const { waitForLoginState } = deps;
  const createLoginError = createAuthError;
  const deadline = Math.min(runDeadline, Date.now() + BROWSER_LOGIN_WAIT_MS);
  const first = await waitForLoginState(page, {
    states: ["authenticated", "two_factor"],
    timeoutMs: deadline - Date.now(),
    pollMs: 250,
  });
  if (first.state === "authenticated" && Date.now() < deadline) return;
  if (first.state !== "two_factor") {
    throw createLoginError("AUTH_BROWSER_LOGIN_TIMEOUT", "未在浏览器中完成登录。");
  }
  const completed = await waitForLoginState(page, {
    states: ["authenticated", "login_form"],
    timeoutMs: deadline - Date.now(),
    pollMs: 500,
  });
  if (completed.state === "authenticated" && Date.now() < deadline) return;
  if (completed.state === "login_form") {
    throw createLoginError("AUTH_2FA_NOT_CONFIRMED", "2FA 页面未进入邮箱首页。");
  }
  throw createLoginError("AUTH_BROWSER_2FA_TIMEOUT", "未在浏览器中完成 2FA 验证。");
}

export async function loginWithPlaywright(options = {}, deps = {}) {
  const { config, paths, configuredEmail, configuredWebUrl, getPassword, savePassword, askSecret,
    waitForLock, releaseLock, detectLoginState, recoverLoginNavigation, waitForLoginState,
    coremailBrowserCookieUrl, persistAndVerifySession, installPlaywrightBrowser, launchAuthBrowser,
    CHROMIUM_DOWNLOAD_TIMEOUT_MS, importPlaywright, assertPlaywrightAllowed, loginSuccessLines, selectBrowserAuth } = deps;
  const createLoginError = createAuthError;
  const USER_DATA_DIR = paths.browserData;
  const DOWNLOADS_DIR = paths.downloads;
  const BROWSER_LOGIN_WAIT_MS = 300_000;
  const BROWSER_ONLY_RUN_MS = CHROMIUM_DOWNLOAD_TIMEOUT_MS + BROWSER_LOGIN_WAIT_MS + 150_000;
  const browserOnly = options.browserOnly === true;
  const logger = options.logger ?? console;
  const signal = options.signal;
  const runDeadline = Date.now() + BROWSER_ONLY_RUN_MS;
  const timeForBrowserPhase = (maxMs) => {
    signal?.throwIfAborted();
    return Math.max(1, Math.min(maxMs, runDeadline - Date.now()));
  };
  const headless = browserOnly ? false : (options.headless ?? false);
  const updatePassword = options.updatePassword ?? false;

  assertPlaywrightAllowed({ webmailUrl: configuredWebUrl(), context: "login" });
  let playwright;
  try {
    playwright = await importPlaywright();
  } catch {
    if (browserOnly) throw createLoginError("AUTH_BROWSER_LAUNCH_FAILED", "无法加载浏览器组件。");
    throw new Error("[login] Browser runtime is missing. Re-run the Zy-Mail installer to repair it.");
  }
  const { chromium } = playwright;

  // ── Resolve password BEFORE opening the browser ──────────────
  // The browser is the user's only interactive surface for 2FA. Password
  // resolution belongs in the terminal phase. Three cases:
  //   1. --update-password: force re-prompt + overwrite keyring (password changed)
  //   2. keyring has it:    use silently (normal re-run)
  //   3. keyring empty:     prompt + save (first-time setup)
  // In all cases the keyring is populated before the browser opens, so headless
  // auto-refresh by keepalive/pipeline can work unattended afterwards.
  let password = null;
  if (browserOnly) {
    // Panel-first login deliberately never resolves or stores a password here.
    // The user types it into the Coremail page in the headed browser, so no
    // secret crosses the CLI process, the plugin or the DSH host.
    logger.log("[login] 请在浏览器窗口中输入账号、密码及验证码。");
  } else {
    console.log("  · 正在读取本机安全存储中的邮箱密码…");
    if (updatePassword) {
      console.log("  · 准备更新邮箱密码（新密码将覆盖本机安全存储中的旧记录）");
      password = await askSecret("请输入新的邮箱密码（仅保存在本机安全存储）: ");
      if (!password) throw new Error("[login] 未输入邮箱密码。");
      try {
        savePassword(password);
        console.log("  ✔ 邮箱密码已更新并保存到本机安全存储。");
      } catch (e) {
        console.warn("  ⚠ 无法将密码写入系统安全存储: " + (e.message || e));
      }
    } else {
      try {
        password = getPassword();
        console.log("  ✔ 已读取本机安全存储中的邮箱密码。");
      } catch {
        console.log("  · 本机安全存储中尚未保存邮箱密码。");
        password = await askSecret("请输入邮箱密码（仅保存在本机安全存储，不会上传）: ");
        if (!password) throw new Error("[login] 未输入邮箱密码。");
        try {
          savePassword(password);
          console.log("  ✔ 邮箱密码已保存到本机安全存储。");
        } catch {
          console.warn("  ⚠ 无法将密码写入系统安全存储，本次仅在当前登录会话中使用。");
        }
      }
    }
  }

  // Acquire the cross-process browser-data lock BEFORE launching Chromium.
  // Without this, an auto-refresh (keepalive/pipeline) launching on the same
  // persistent profile directory would crash with a SingletonLock error.
  // Interactive login holds the lock for the entire browser session; background
  // refreshers poll-wait and gracefully skip if the user is mid-login.
  const got = await waitForLock(browserOnly ? timeForBrowserPhase(30_000) : 30_000, "zy-mail login", { quiet: browserOnly });
  if (!got) {
    if (browserOnly) throw createLoginError("AUTH_BROWSER_LOCK_BUSY", "认证浏览器正在使用。");
    throw new Error(
      "[login] Another process is using the browser profile. Close it (or wait for it to finish) and retry."
    );
  }

  let context;
  try {
    mkdirSync(DOWNLOADS_DIR, { recursive: true });

    try {
      context = await launchAuthBrowser(chromium, USER_DATA_DIR, {
        headless,
        viewport: { width: config.browser.viewportWidth, height: config.browser.viewportHeight },
        slowMo: config.browser.slowMo,
        downloadsPath: DOWNLOADS_DIR,
        args: [`--default-download-directory=${DOWNLOADS_DIR}`],
        ignoreDefaultArgs: ["--disable-extensions"],
      }, {
        signal,
        launchTimeout: browserOnly ? timeForBrowserPhase : undefined,
        download: async () => {
          if (browserOnly) logger.log("[login] 正在下载认证浏览器组件。");
          try {
            await installPlaywrightBrowser({
              quiet: browserOnly,
              timeoutMs: browserOnly ? timeForBrowserPhase(CHROMIUM_DOWNLOAD_TIMEOUT_MS) : CHROMIUM_DOWNLOAD_TIMEOUT_MS,
              signal,
            });
          } catch (error) {
            signal?.throwIfAborted();
            if (!browserOnly) throw error;
            throw createLoginError("AUTH_BROWSER_INSTALL_FAILED", "Chromium 下载未完成。");
          }
          logger.log("[login] Retrying browser launch...");
        },
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (browserOnly && error?.code !== "AUTH_BROWSER_INSTALL_FAILED") {
        throw createLoginError("AUTH_BROWSER_LAUNCH_FAILED", "无法启动认证浏览器。");
      }
      throw error;
    }
    if (options.onContext) await options.onContext(context);

    // Download handling is done by the caller (fetch-unread.js) via page.waitForEvent("download")
    // to avoid double-saveAs race conditions.

    // Use existing pages or create new one
    const pages = context.pages();
    const page = pages.length > 0 ? pages[0] : await context.newPage();

    if (!browserOnly) {
      console.log("\n请在浏览器中完成 Coremail 登录与 2FA 验证。");
      console.log("在终端出现“Session 已验证保存”前，请不要关闭浏览器。\n");
    }
    await page.goto(configuredWebUrl(), {
      waitUntil: "domcontentloaded",
      ...(browserOnly ? { timeout: timeForBrowserPhase(30_000) } : {}),
    });

    if (browserOnly) {
      const browserClosed = new AbortController();
      const cancel = () => browserClosed.abort(createLoginError("AUTH_BROWSER_CLOSED", "认证浏览器已关闭。"));
      const verificationSignal = signal
        ? AbortSignal.any([signal, browserClosed.signal])
        : browserClosed.signal;
      page.once?.("close", cancel);
      context.once?.("close", cancel);
      try {
        await waitForBrowserOnlyLogin(page, runDeadline, deps);
        const session = await persistSessionFromPage(page, logger, verificationSignal, deps);
        selectBrowserAuth();
        return { browser: context, context, page, session };
      } finally {
        page.off?.("close", cancel);
        context.off?.("close", cancel);
      }
    }

    const initialState = await waitForLoginState(page, {
      states: ["authenticated", "two_factor", "login_form"],
      timeoutMs: 15000,
      pollMs: 250,
    });

    // Check if already logged in, based on observable page state rather than URL alone.
    if (initialState.state === "authenticated") {
      console.log(`✔ 已检测到有效登录状态 — ${await page.title()}`);
      const session = await persistSessionFromPage(page, console, undefined, deps);
      return { browser: context, context, page, session };
    }

    let loginState = initialState;
    if (loginState.state !== "two_factor") {
      // Fill credentials and submit — password already resolved above.
      console.log("  · 正在自动填入邮箱账号与密码并提交登录…");
      await page.fill("#uid", configuredEmail());
      // Filling uid (or an async redirect) may auto-authenticate; re-check before password.
      const afterUidState = await detectLoginState(page);
      if (afterUidState.state === "authenticated") {
        console.log(`✔ 已自动完成登录 — ${await page.title()}`);
        loginState = afterUidState;
      } else {
        await page.fill("#fakePassword", password);
        await sleep(300);
        try {
          await Promise.all([
            // waitUntil: "commit" — Coremail 登录后是多级 302+JS 跳转链，默认 "load" 会被下一跳 abort 并抛 ERR_ABORTED/frame detached
            page.waitForURL(/sid=/, { timeout: 30000, waitUntil: "commit" }),
            page.click("button.j-submit"),
          ]);
        } catch (error) {
          const recovered = await recoverLoginNavigation(page, error);
          console.log(`  · 登录页面跳转已恢复（当前状态: ${recovered.state}）`);
        }
      }

      await sleep(2000);
      loginState = await waitForLoginState(page, {
        states: ["authenticated", "two_factor", "login_form"],
        timeoutMs: 30000,
        pollMs: 250,
      });
    }

    // Check for 2FA from the page state, not from the presence of sid in the URL.
    if (loginState.state === "login_form") {
      throw createLoginError("AUTH_LOGIN_REJECTED", "Coremail 账号或密码未通过验证。");
    }
    if (loginState.state === "two_factor") {
      try {
        const trustBox = await page.$("input.j-authorize-device");
        if (trustBox && !(await trustBox.isChecked())) {
          await page.click("label.authorize-device-wrap, .authorize-device-wrap i.checkbox");
          console.log("  ✔ 已自动勾选「信任此设备」");
        }
      } catch {}
      const completed = await waitForLoginState(page, {
        states: ["authenticated", "login_form"],
        timeoutMs: 120000,
        pollMs: 500,
      });
      if (completed.state === "login_form") {
        throw createLoginError("AUTH_2FA_NOT_CONFIRMED", "2FA 页面未进入邮箱首页。");
      }
      if (completed.state === "authenticated") {
        console.log("✔ 2FA 已确认，已检测到邮箱首页。");
        loginState = completed;
      } else {
        console.log("\n尚未自动确认 2FA。请在浏览器中完成验证码，并确认页面已进入邮箱首页。");
        console.log("在看到“Session 已验证保存”前，请保持浏览器打开；完成后在终端输入 done。\n");
        const confirmation = await ask("> ", { page, context });
        if (confirmation.toLowerCase() !== "done") {
          throw createLoginError("AUTH_2FA_NOT_CONFIRMED", "未收到 done，2FA 尚未确认。");
        }
        loginState = await waitForLoginState(page, {
          states: ["authenticated"],
          timeoutMs: 15000,
          pollMs: 250,
        });
        if (loginState.state !== "authenticated") {
          throw createLoginError("AUTH_2FA_NOT_CONFIRMED", "输入 done 后仍未检测到邮箱首页。");
        }
        console.log("✔ 已确认浏览器进入邮箱首页。");
      }
    } else if (loginState.state === "authenticated") {
      console.log("✔ 已检测到无需额外 2FA。");
    } else {
      throw createLoginError("AUTH_2FA_NOT_CONFIRMED", "未检测到 Coremail 已认证页面。");
    }

    console.log(`✔ Coremail 页面已进入邮箱首页：${await page.title()}`);
    // Persist the freshly authenticated session so keepalive/pipeline pick it up
    // without another browser round-trip.
    const session = await persistSessionFromPage(page, console, undefined, deps);
    // NOTE: the browser-data lock is intentionally NOT released here. The caller
    // (CLI entry point or programmatic) owns the browser context and must release
    // the lock after closing it. See releaseLock() usage in the CLI entry below.
    return { browser: context, context, page, session };

  } catch (err) {
    // On any failure (browser launch, navigation, 2FA timeout), release the lock
    // so background refreshers are not blocked. Close the browser if it launched.
    if (context) await context.close().catch(() => {});
    releaseLock();
    throw err;
  }
}
