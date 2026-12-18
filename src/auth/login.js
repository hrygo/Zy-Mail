import { selectBrowserAuth, usesBrowserAuth } from "./mode.js";

import { createInterface } from "node:readline";
import { configuredEmail, configuredWebUrl, getPassword, savePassword, askSecret } from "./credentials.js";
import { waitForLock, releaseLock } from "./browser-lock.js";
import { detectLoginState, recoverLoginNavigation, waitForLoginState } from "./login-state.js";
import { createLoginSignalController } from "./login-signal.js";
import { coremailBrowserCookieUrl, persistAndVerifySession } from "./session-verification.js";
import { getRuntimeHandshake } from "./runtime-handshake.js";
import { requestBrokerAuth } from "./auth-broker-client.js";
import { discoverDesktopAttach } from "./desktop-attach.js";
import { paths } from "../paths.js";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { CHROMIUM_DOWNLOAD_TIMEOUT_MS, launchAuthBrowser } from "./browser-runtime.js";
import { installerResumeCommand } from "../install/process.js";
import { assertProductProfileAvailable } from "../product-profile.js";
import { assertPlaywrightAllowed, PLAYWRIGHT_DISABLED_CODE } from "./desktop-browser-guard.js";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const USER_DATA_DIR = paths.browserData;
const DOWNLOADS_DIR = paths.downloads;
const BROWSER_LOGIN_WAIT_MS = 300_000;
// Leave room for downloading Chromium and the full browser sign-in window.
const BROWSER_ONLY_RUN_MS = CHROMIUM_DOWNLOAD_TIMEOUT_MS + BROWSER_LOGIN_WAIT_MS + 150_000;
const SESSION_RETRY_HINT = "请重新运行 `zy-mail login` 重试，并在终端出现“Session 已验证保存”前不要关闭浏览器。";

function createLoginError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

export function loginSuccessLines() {
  return [
    "✔ Coremail 登录状态已确认",
    "正在写入并回读校验 Session…",
    "✔ Session 已验证保存",
    "✔ 已使用保存的 Session 完成 Coremail API 验证",
    "认证成功，正在关闭认证浏览器并继续安装 WebUI…",
  ];
}

export function loginCloseLines({ platform = process.platform, continueInstall = false } = {}) {
  return [
    "认证成功，正在关闭认证浏览器…",
    "认证浏览器已安全关闭。",
    continueInstall
      ? "安装器将继续注册并验证 WebUI 服务。"
      : `下一步：运行 \`${installerResumeCommand(platform)}\`，由安装器注册并验证 WebUI 服务。`,
  ];
}

export function formatLoginError(error, { platform = process.platform } = {}) {
  const messages = {
    AUTH_BROWSER_CLOSED: "认证浏览器已关闭，Session 尚未验证保存。请重新运行 `zy-mail login`，并在终端出现“Session 已验证保存”前不要关闭浏览器。",
    AUTH_2FA_NOT_CONFIRMED: "2FA 尚未确认，Session 未保存。请在浏览器中完成验证并确认进入邮箱首页后重试。",
    AUTH_SESSION_INVALID: `未提取到完整的 Coremail Session，认证未完成。${SESSION_RETRY_HINT}`,
    AUTH_SESSION_ORIGIN_MISMATCH: "认证页面与已配置的 Coremail 地址不一致。请从 Zy-Mail 重新发起登录。",
    AUTH_SESSION_PERSIST_FAILED: `Session 未写入本机，认证未完成。${SESSION_RETRY_HINT}`,
    AUTH_SESSION_READBACK_FAILED: `Session 回读校验失败，认证未完成。${SESSION_RETRY_HINT}`,
    AUTH_SESSION_API_VERIFY_FAILED: `Coremail API 验证失败，认证未完成。${SESSION_RETRY_HINT}`,
    AUTH_LOGIN_REJECTED: "Coremail 登录未完成，请检查账号或密码后重试。",
    AUTH_INPUT_CLOSED: "终端输入已关闭，2FA 尚未确认。请重新运行 `zy-mail login`。",
    AUTH_BROWSER_LOGIN_TIMEOUT: "未在浏览器中完成登录。请重新发起登录，并在浏览器窗口内输入账号与密码。",
    AUTH_BROWSER_2FA_TIMEOUT: "未在浏览器中完成 2FA 验证。请重新发起登录并在浏览器内完成验证码。",
    AUTH_BROWSER_LOCK_BUSY: "另一个进程正在使用认证浏览器。请等待它退出后重试。",
    AUTH_BROWSER_INSTALL_FAILED: "Chromium 下载未完成。请确认网络可访问浏览器组件下载服务后重试。",
    AUTH_BROWSER_LAUNCH_FAILED: "无法启动认证浏览器。请检查本机浏览器组件并重试。",
    AUTH_LOGIN_INTERRUPTED: "浏览器登录已中断。请重新发起登录。",
    [PLAYWRIGHT_DISABLED_CODE]: "桌面端已禁用 Playwright 浏览器回退。请通过原生桌面登录窗口或在 Webmail 中完成操作。",
  };
  return messages[error?.code]
    || `浏览器登录未完成。请重新运行 \`zy-mail login\`；如果这是安装流程，请随后运行 \`${installerResumeCommand(platform)}\`。`;
}

function ask(query, { page, context } = {}) {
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
async function persistSessionFromPage(page, logger = console, signal) {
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

async function waitForBrowserOnlyLogin(page, runDeadline) {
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

/**
 * Interactive browser login for Coremail XT5.
 *
 * Resolves the password from the system keyring BEFORE opening the browser,
 * so the browser is the user's only interactive surface (for 2FA SMS).
 * On success, persists the session to api-session.json.
 *
 * @param {object} [options]
 * @param {boolean} [options.headless=false] — always false for interactive login
 * @param {boolean} [options.updatePassword=false] — force re-prompt + overwrite keyring
 * @param {boolean} [options.browserOnly=false] — panel-first login: never read the
 *   keyring, never autofill credentials, never prompt on stdin. The user types
 *   the password and 2FA code in the headed browser; the CLI only waits for the
 *   authenticated page and persists the resulting session. Credentials do not
 *   pass through this process or the DSH host.
 * @returns {Promise<{browser: import("playwright-core").BrowserContext, context: import("playwright-core").BrowserContext, page: import("playwright-core").Page}>}
 *
 * ⚠️ LOCK CONTRACT: This function acquires a cross-process browser-data lock
 * (via waitForLock) and does NOT release it on success. The caller MUST call
 * releaseLock() from "./browser-lock.js" after closing the browser context.
 * On error (any throw), the lock IS released automatically in the catch block.
 */
export async function login(options = {}) {
  const browserOnly = options.browserOnly === true;
  const logger = options.logger ?? console;
  const signal = options.signal;
  const runDeadline = Date.now() + BROWSER_ONLY_RUN_MS;
  const timeForBrowserPhase = (maxMs) => {
    signal?.throwIfAborted();
    return Math.max(1, Math.min(maxMs, runDeadline - Date.now()));
  };
  if (browserOnly && !existsSync(paths.profileCurrent)) {
    const { provisionEmbeddedPolicy } = await import("../install/payload.js");
    await provisionEmbeddedPolicy({ packageRoot: PKG_ROOT, policyRoot: paths.policyRoot });
  }
  assertProductProfileAvailable();
  const handshake = getRuntimeHandshake();
  let broker = options.authBroker ?? handshake?.authBroker;
  if (!broker) {
    const attached = await (options.discoverDesktopAttachImpl ?? discoverDesktopAttach)();
    if (attached?.authBroker) broker = attached.authBroker;
  }
  if (broker) {
    const requestBroker = options.requestBrokerAuthImpl ?? requestBrokerAuth;
    const persistSession = options.persistAndVerifySessionImpl ?? persistAndVerifySession;
    const accountHint = options.accountHint
      || handshake?.canonicalAccountEmail
      || configuredEmail()
      || process.env.COREMAIL_ACCOUNT_HINT?.trim()
      || undefined;
    const brokerResult = await requestBroker({
      mode: "interactive",
      accountHint,
      coremailUrl: configuredWebUrl(),
      reason: "interactive_login",
      broker,
      timeoutMs: BROWSER_LOGIN_WAIT_MS,
      signal,
    });
    coremailBrowserCookieUrl(brokerResult.finalUrl);
    const canonicalEmail = handshake?.canonicalAccountEmail;
    if (canonicalEmail && brokerResult.extractedAccount
      && brokerResult.extractedAccount.toLowerCase() !== canonicalEmail.toLowerCase()) {
      throw createLoginError("AUTH_ACCOUNT_MISMATCH", "登录账号与当前企业身份不一致");
    }
    const effectiveAccount = canonicalEmail
      || brokerResult.extractedAccount
      || configuredEmail()
      || accountHint
      || undefined;
    const [, verifyingLine, savedLine, apiVerifiedLine] = loginSuccessLines();
    logger.log(verifyingLine);
    const session = await persistSession({
      sid: brokerResult.sid,
      cookieString: brokerResult.cookieString,
      auth: brokerResult.auth,
      ...(effectiveAccount ? { verified_account: effectiveAccount } : {}),
    }, { signal });
    logger.log(savedLine);
    logger.log(apiVerifiedLine);
    selectBrowserAuth();
    return { browser: null, context: null, page: null, session };
  }

  assertPlaywrightAllowed({ webmailUrl: configuredWebUrl(), context: "login" });
  const headless = browserOnly ? false : (options.headless ?? false);
  const updatePassword = options.updatePassword ?? false;
  let playwright;
  try {
    playwright = await import("playwright-core");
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
          const { installPlaywrightBrowser } = await import("./browser-session.js");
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
        await waitForBrowserOnlyLogin(page, runDeadline);
        const session = await persistSessionFromPage(page, logger, verificationSignal);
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
      const session = await persistSessionFromPage(page);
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
    const session = await persistSessionFromPage(page);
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

export async function runInteractiveLogin({ updatePassword = false, browserOnly = false, logger = console } = {}) {
  browserOnly ||= !updatePassword && usesBrowserAuth();
  let exitCode = 0;
  let failure;
  const cancelLogin = new AbortController();
  const signalController = createLoginSignalController();
  const handleSignal = async () => {
    exitCode = 130;
    cancelLogin.abort(createLoginError("AUTH_LOGIN_INTERRUPTED", "浏览器登录已中断。"));
    await signalController.handleSignal();
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);
  try {
    const { browser } = await login({
      updatePassword,
      browserOnly,
      logger,
      signal: cancelLogin.signal,
      onContext: signalController.attachContext,
    });
    const [closingLine, closedLine, nextLine] = loginCloseLines({
      continueInstall: process.env.ZYMAIL_INSTALLER_DRIVEN === "1",
    });
    logger.log(closingLine);
    if (browser?.close) await browser.close();
    logger.log(browserOnly ? closedLine : `${closedLine} ${nextLine}`);
  } catch (e) {
    failure = e;
    if (!signalController.interrupted) exitCode = 1;
  } finally {
    // Release the cross-process lock after the browser is closed so background
    // refreshers (keepalive/pipeline) can safely use the profile directory again.
    releaseLock();
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
  }

  return { exitCode, error: failure };
}

if (process.argv[1] && process.argv[1].includes("login.js")) {
  const { exitCode, error } = await runInteractiveLogin({
    updatePassword: process.argv.includes("--update-password") || process.argv.includes("-u"),
    browserOnly: process.argv.includes("--browser-only"),
  });
  if (error) console.error(formatLoginError(error));
  if (exitCode) process.exit(exitCode);
}
