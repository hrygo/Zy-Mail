/**
 * Interactive login orchestration (application layer).
 *
 * Prefers the native desktop AuthBroker (runtime handshake → explicit override
 * → instance-lock v2 discovery): request an interactive login, verify origin
 * and account ownership, persist and verify the session, then announce success.
 * Only when no desktop broker is attached does it hand off to the isolated
 * Playwright compatibility adapter.
 */
import {
  resolveVerifiedAccount,
  sessionAccountMatches,
} from "../../domain/auth/session.js";
import { createAccountMismatchError, createAuthError } from "../../domain/auth/errors.js";

const BROWSER_LOGIN_WAIT_MS = 300_000;

/**
 * @param {{
 *   assertProductProfileAvailable: () => object,
 *   getRuntimeHandshake: () => object|null,
 *   discoverDesktopAttach: (options?: object) => Promise<object|null>,
 *   requestBrokerAuth: (options: object) => Promise<object>,
 *   persistAndVerifySession: (session: object, options?: object) => Promise<object>,
 *   coremailBrowserCookieUrl: (pageUrl: string) => string,
 *   configuredEmail: () => (string|undefined),
 *   configuredWebUrl: () => string,
 *   selectBrowserAuth: () => void,
 *   usesBrowserAuth: () => boolean,
 *   assertPlaywrightAllowed: (options: object) => void,
 *   loginSuccessLines: () => string[],
 *   loginCloseLines: (options?: object) => string[],
 *   createLoginSignalController: () => object,
 *   releaseLock: () => void,
 *   provisionEmbeddedPolicyIfNeeded: () => Promise<void>,
 *   loginWithPlaywright: (options: object) => Promise<object>,
 * }} dependencies
 */
export function createLoginUseCase(dependencies) {
  const {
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
    loginWithPlaywright,
  } = dependencies;

  /**
   * Interactive Coremail login. Prefers the desktop AuthBroker; otherwise uses
   * the isolated Playwright compatibility adapter.
   *
   * ⚠️ LOCK CONTRACT: the browser path acquires a cross-process browser-data
   * lock (via waitForLock) and does NOT release it on success. The caller MUST
   * call releaseLock() after closing the browser context. On error the adapter
   * releases the lock itself.
   */
  async function login(options = {}) {
    const browserOnly = options.browserOnly === true;
    const logger = options.logger ?? console;
    const signal = options.signal;

    if (browserOnly) await provisionEmbeddedPolicyIfNeeded();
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
      if (!sessionAccountMatches(canonicalEmail, brokerResult.extractedAccount)) {
        throw createAccountMismatchError();
      }
      const effectiveAccount = resolveVerifiedAccount({
        canonicalAccountEmail: canonicalEmail,
        extractedAccount: brokerResult.extractedAccount,
        configuredEmail: configuredEmail(),
        accountHint,
      });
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
    return loginWithPlaywright(options);
  }

  async function runInteractiveLogin({ updatePassword = false, browserOnly = false, logger = console } = {}) {
    browserOnly ||= !updatePassword && usesBrowserAuth();
    let exitCode = 0;
    let failure;
    const cancelLogin = new AbortController();
    const signalController = createLoginSignalController();
    const handleSignal = async () => {
      exitCode = 130;
      cancelLogin.abort(createAuthError("AUTH_LOGIN_INTERRUPTED", "浏览器登录已中断。"));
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
      logger.log(browserOnly ? closedLine : closedLine + " " + nextLine);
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

  return { login, runInteractiveLogin };
}
