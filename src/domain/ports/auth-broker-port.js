import { definePort } from "./contract.js";

/**
 * AuthBrokerPort — driven port for obtaining and maintaining the Coremail
 * session. A native desktop broker is preferred; a browser compatibility
 * adapter and the session store live behind this contract.
 *
 * @typedef {object} AuthSession
 * @property {string} sid
 * @property {string} cookieString
 * @property {object|null} [auth]
 * @property {string} finalUrl
 * @property {string|null} [extractedAccount]
 *
 * @typedef {object} AuthBrokerRequest
 * @property {"silent"|"interactive"} [mode]
 * @property {string} [reason]
 * @property {string} [accountHint]
 * @property {AbortSignal} [signal]
 *
 * @typedef {object} AuthBrokerPortContract
 * @property {(options?: { accountHint?: string }) => Promise<AuthSession|null>} loadSession
 * @property {(session: AuthSession) => Promise<AuthSession>} saveSession
 * @property {() => Promise<void>} clearSession
 * @property {(options?: AuthBrokerRequest) => Promise<AuthSession>} refreshSession
 * @property {(options?: AuthBrokerRequest) => Promise<AuthSession>} requestBrokerAuth
 * @property {() => Promise<{ authenticated: boolean, account: string|null, source: string }>} describeAuthState
 */
export const AuthBrokerPort = definePort("AuthBrokerPort", [
  "loadSession",
  "saveSession",
  "clearSession",
  "refreshSession",
  "requestBrokerAuth",
  "describeAuthState",
]);
