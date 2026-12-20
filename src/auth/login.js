/**
 * Interactive login for Coremail XT5 (legacy-compatible entry point).
 *
 * Orchestration lives in `src/application/auth/interactive-login.js`.
 * The Playwright browser fallback lives in the isolated
 * `src/infrastructure/headless-compat/playwright-browser.js` adapter and is
 * reached only when no desktop AuthBroker is attached and Playwright is allowed.
 * The desktop Sidecar never imports this module.
 */
import { selectBrowserAuth, usesBrowserAuth } from "./mode.js";
import { configuredEmail, configuredWebUrl, getPassword, savePassword, askSecret } from "./credentials.js";
import { waitForLock, releaseLock } from "./browser-lock.js";
import { detectLoginState, recoverLoginNavigation, waitForLoginState } from "./login-state.js";
import { createLoginSignalController } from "./login-signal.js";
import { coremailBrowserCookieUrl, persistAndVerifySession } from "./session-verification.js";
import { getRuntimeHandshake } from "./runtime-handshake.js";
import { requestBrokerAuth } from "./auth-broker-client.js";
import { discoverDesktopAttach } from "./desktop-attach.js";
import { paths } from "../paths.js";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { CHROMIUM_DOWNLOAD_TIMEOUT_MS, launchAuthBrowser } from "./browser-runtime.js";
import { installerResumeCommand, safeSpawn } from "../install/process.js";
import { assertProductProfileAvailable } from "../product-profile.js";
import { assertPlaywrightAllowed, PLAYWRIGHT_DISABLED_CODE } from "./desktop-browser-guard.js";
import { SESSION_RETRY_HINT } from "../application/auth/session-import.js";
import { createLoginUseCase } from "../application/auth/interactive-login.js";
import { loginWithPlaywright } from "../infrastructure/headless-compat/playwright-browser.js";
import { installPlaywrightBrowser as installPlaywrightBrowserCompat } from "../infrastructure/headless-compat/playwright-browser.js";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const requireFromHere = createRequire(import.meta.url);
const resolvePlaywrightCli = () => join(dirname(requireFromHere.resolve("playwright-core/package.json")), "cli.js");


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

async function provisionEmbeddedPolicyIfNeeded() {
  if (existsSync(paths.profileCurrent)) return;
  const { provisionEmbeddedPolicy } = await import("../install/payload.js");
  await provisionEmbeddedPolicy({ packageRoot: PKG_ROOT, policyRoot: paths.policyRoot });
}

const playwrightLoginDeps = {
  config,
  paths,
  configuredEmail,
  configuredWebUrl,
  getPassword,
  savePassword,
  askSecret,
  waitForLock,
  releaseLock,
  detectLoginState,
  recoverLoginNavigation,
  waitForLoginState,
  coremailBrowserCookieUrl,
  persistAndVerifySession,
  installPlaywrightBrowser: (options) => installPlaywrightBrowserCompat(options, {
    assertPlaywrightAllowed,
    safeSpawn,
    resolvePlaywrightCli,
    CHROMIUM_DOWNLOAD_TIMEOUT_MS,
  }),
  launchAuthBrowser,
  CHROMIUM_DOWNLOAD_TIMEOUT_MS,
  importPlaywright: () => import("playwright-core"),
  assertPlaywrightAllowed,
  loginSuccessLines,
  selectBrowserAuth,
};

const { login, runInteractiveLogin } = createLoginUseCase({
  assertProductProfileAvailable,
  getRuntimeHandshake,
  discoverDesktopAttach,
  requestBrokerAuth,
  persistAndVerifySession,
  coremailBrowserCookieUrl,
  configuredEmail,
  configuredWebUrl,
  selectBrowserAuth,
  usesBrowserAuth,
  assertPlaywrightAllowed,
  loginSuccessLines,
  loginCloseLines,
  createLoginSignalController,
  releaseLock,
  provisionEmbeddedPolicyIfNeeded,
  loginWithPlaywright: (options) => loginWithPlaywright(options, playwrightLoginDeps),
});

export { login, runInteractiveLogin };

if (process.argv[1] && process.argv[1].includes("login.js")) {
  const { exitCode, error } = await runInteractiveLogin({
    updatePassword: process.argv.includes("--update-password") || process.argv.includes("-u"),
    browserOnly: process.argv.includes("--browser-only"),
  });
  if (error) console.error(formatLoginError(error));
  if (exitCode) process.exit(exitCode);
}
