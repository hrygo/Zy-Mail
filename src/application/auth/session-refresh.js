/**
 * Silent session refresh use case (application layer).
 *
 * Resolves the preferred AuthBroker (runtime handshake → explicit override →
 * live desktop attach via instance-lock v2), requests a silent/interactive
 * session, enforces account ownership and origin rules, then persists the
 * verified session through the session-import boundary. When no desktop broker
 * is attached it delegates to the isolated Playwright compatibility adapter.
 */
import {
  resolveVerifiedAccount,
  sessionAccountMatches,
} from "../../domain/auth/session.js";
import { createAccountMismatchError } from "../../domain/auth/errors.js";

/**
 * @param {{
 *   getRuntimeHandshake: () => object|null,
 *   discoverDesktopAttach: (options?: object) => Promise<object|null>,
 *   requestBrokerAuth: (options: object) => Promise<object>,
 *   persistAndVerifySession: (session: object, options?: object) => Promise<object>,
 *   coremailBrowserCookieUrl: (pageUrl: string) => string,
 *   configuredEmail: () => (string|undefined),
 *   configuredWebUrl: () => string,
 *   selectBrowserAuth: () => void,
 *   assertProductProfileAvailable: () => object,
 *   assertPlaywrightAllowed: (options: object) => void,
 *   refreshWithPlaywright: (options: object) => Promise<object>,
 * }} dependencies
 */
export function createSessionRefreshUseCase(dependencies) {
  const {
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
    refreshWithPlaywright,
  } = dependencies;

  return async function refreshSession(options = {}) {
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
      if (!sessionAccountMatches(canonicalEmail, brokerResult.extractedAccount)) {
        throw createAccountMismatchError();
      }
      const verifiedAccount = resolveVerifiedAccount({
        canonicalAccountEmail: canonicalEmail,
        extractedAccount: brokerResult.extractedAccount,
        configuredEmail: configuredEmail(),
      });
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
    return refreshWithPlaywright(options);
  };
}
