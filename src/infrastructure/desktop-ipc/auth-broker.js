/**
 * DesktopIpcAuthBroker — AuthBrokerPort implementation bound to the native
 * desktop holder's `/internal/coremail-auth` endpoint.
 *
 * Broker coordinates come either from the RuntimeStdinHandshake, from
 * `instance-lock.json` v2 + `POST /control/attach-info` discovery, or from an
 * explicit descriptor. Session persistence and identity helpers are injected by
 * the composition/legacy facade so the infrastructure layer stays independent
 * of SQLite, profile files and legacy auth modules.
 */
import { AuthBrokerPort } from "../../domain/ports/auth-broker-port.js";
import {
  normalizeAccountEmail,
  resolveVerifiedAccount,
  sessionAccountMatches,
} from "../../domain/auth/session.js";
import { createAccountMismatchError, createAuthError } from "../../domain/auth/errors.js";
import { requestBrokerAuth } from "./auth-broker-client.js";
import { discoverDesktopAttach } from "./instance-lock.js";

export class DesktopIpcAuthBroker {
  /**
   * @param {{
   *   broker?: object|null,
   *   resolveBroker?: (() => Promise<object|null>)|null,
   *   requestBrokerAuthImpl?: Function,
   *   loadSession?: Function,
   *   saveSession?: Function,
   *   clearSession?: Function,
   *   getConfiguredEmail?: () => (string|undefined),
   *   getCoremailUrl?: () => (string|undefined),
   *   getCanonicalAccountEmail?: () => (string|undefined),
   *   onSessionSelected?: () => void,
   *   timeoutMs?: number,
   *   interactiveTimeoutMs?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this._broker = options.broker ?? null;
    this._resolveBroker = options.resolveBroker ?? null;
    this._requestBrokerAuthImpl = options.requestBrokerAuthImpl ?? requestBrokerAuth;
    this._loadSession = options.loadSession ?? (() => null);
    this._saveSession = options.saveSession ?? (async () => {});
    this._clearSession = options.clearSession ?? (async () => {});
    this._getConfiguredEmail = options.getConfiguredEmail ?? (() => undefined);
    this._getCoremailUrl = options.getCoremailUrl ?? (() => undefined);
    this._getCanonicalAccountEmail = options.getCanonicalAccountEmail ?? (() => undefined);
    this._onSessionSelected = options.onSessionSelected ?? (() => {});
    this._timeoutMs = options.timeoutMs ?? 35_000;
    this._interactiveTimeoutMs = options.interactiveTimeoutMs ?? 300_000;
    AuthBrokerPort.assert(this, "DesktopIpcAuthBroker");
  }

  /** Resolve the configured broker descriptor (explicit, handshake or attach). */
  async resolveBroker() {
    if (this._broker) return this._broker;
    if (this._resolveBroker) this._broker = await this._resolveBroker();
    return this._broker ?? null;
  }

  /** Low-level request with account-ownership validation. */
  async _request(options = {}) {
    const mode = options.mode ?? "silent";
    const broker = await this.resolveBroker();
    if (!broker) throw createAuthError("AUTH_BROKER_UNAVAILABLE", "AuthBroker is not configured");
    const result = await this._requestBrokerAuthImpl({
      mode,
      accountHint: options.accountHint ?? this._getCanonicalAccountEmail() ?? this._getConfiguredEmail(),
      coremailUrl: options.coremailUrl ?? this._getCoremailUrl(),
      reason: options.reason ?? (mode === "interactive" ? "interactive_login" : "session_refresh"),
      broker,
      timeoutMs: options.timeoutMs ?? (mode === "interactive" ? this._interactiveTimeoutMs : this._timeoutMs),
      signal: options.signal,
    });
    const canonical = options.canonicalAccountEmail ?? this._getCanonicalAccountEmail();
    if (!sessionAccountMatches(canonical, result.extractedAccount)) {
      throw createAccountMismatchError();
    }
    const verifiedAccount = resolveVerifiedAccount({
      canonicalAccountEmail: canonical,
      extractedAccount: result.extractedAccount,
      configuredEmail: this._getConfiguredEmail?.(),
      accountHint: options.accountHint,
    });
    return {
      ...result,
      ...(verifiedAccount ? { verified_account: normalizeAccountEmail(verifiedAccount) } : {}),
    };
  }

  async loadSession(options = {}) {
    return this._loadSession(options);
  }

  async saveSession(session) {
    await this._saveSession(session);
    return session;
  }

  async clearSession() {
    await this._clearSession();
  }

  async refreshSession(options = {}) {
    const session = await this._request({ ...options, mode: options.mode ?? "silent" });
    this._onSessionSelected();
    return session;
  }

  async requestBrokerAuth(options = {}) {
    const session = await this._request({ ...options, mode: options.mode ?? "interactive" });
    this._onSessionSelected();
    return session;
  }

  async describeAuthState() {
    let session = null;
    try { session = await this._loadSession(); } catch { session = null; }
    const authenticated = Boolean(session?.sid && session?.cookieString);
    return {
      authenticated,
      account: authenticated ? (session.verified_account ?? session.account ?? null) : null,
      source: authenticated ? "desktop-ipc" : "none",
    };
  }
}

export function createDesktopIpcAuthBroker(options = {}) {
  return new DesktopIpcAuthBroker(options);
}

/**
 * Discover the live desktop holder via instance-lock.json v2 + attach-info and
 * return an AuthBrokerPort bound to its /internal/coremail-auth channel.
 * Returns null when no live desktop holder is attached.
 */
export async function discoverDesktopIpcAuthBroker({
  env = process.env,
  dataDir,
  timeoutMs = 1500,
  readFile,
  requestImpl,
  ...brokerOptions
} = {}) {
  const attached = await discoverDesktopAttach({ env, dataDir, timeoutMs, readFile, requestImpl });
  if (!attached?.authBroker) return null;
  return new DesktopIpcAuthBroker({ ...brokerOptions, broker: attached.authBroker });
}
