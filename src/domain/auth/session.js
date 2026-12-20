import { createAuthError } from "./errors.js";

/**
 * Pure Session entity and validity rules. Zero I/O, zero framework imports.
 *
 * Every rule here is shared by the application auth use cases, the Coremail
 * gateway, the desktop-ipc AuthBroker and the legacy auth facades so they
 * cannot drift. Credential values (sid, cookies, auth tokens) are never
 * returned from the redaction helpers.
 */

export const SID_PREFIX_LENGTH = 12;

/** Canonical comparison form for account identities (trim + lowercase). */
export function normalizeAccountEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** Redacted SID label safe for logs and error messages. */
export function sidPrefix(sid, length = SID_PREFIX_LENGTH) {
  return String(sid ?? "").slice(0, length);
}

/**
 * Redaction policy for a session: only structural facts leave the boundary.
 * @returns {{ hasSid: boolean, hasCookie: boolean, sidPrefix: string, hasAuth: boolean, verifiedAccount: string|null }}
 */
export function redactSession(session) {
  const safe = session && typeof session === "object" ? session : {};
  return {
    hasSid: typeof safe.sid === "string" && safe.sid.length > 0,
    hasCookie: typeof safe.cookieString === "string" && safe.cookieString.length > 0,
    sidPrefix: sidPrefix(safe.sid),
    hasAuth: Boolean(safe.auth),
    verifiedAccount: typeof safe.verified_account === "string" ? safe.verified_account : null,
  };
}

export function hasRequiredSessionFields(session) {
  return typeof session?.sid === "string" && session.sid.trim().length > 0
    && typeof session?.cookieString === "string" && session.cookieString.trim().length > 0;
}

export function isSameSession(left, right) {
  return hasRequiredSessionFields(left)
    && hasRequiredSessionFields(right)
    && left.sid === right.sid
    && left.cookieString === right.cookieString;
}

/**
 * Account ownership rule: an explicit canonical account must match the
 * account extracted from the broker, case-insensitively. Missing values are
 * not a mismatch.
 */
export function sessionAccountMatches(canonicalAccountEmail, extractedAccount) {
  const canonical = normalizeAccountEmail(canonicalAccountEmail);
  const extracted = normalizeAccountEmail(extractedAccount);
  if (!canonical || !extracted) return true;
  return canonical === extracted;
}

/**
 * Precedence for the persisted verified_account claim: the canonical runtime
 * identity wins, then the account extracted from the broker, then the local
 * configured identity, then the caller's hint.
 */
export function resolveVerifiedAccount({
  canonicalAccountEmail,
  extractedAccount,
  configuredEmail,
  accountHint,
} = {}) {
  return canonicalAccountEmail
    || extractedAccount
    || configuredEmail
    || accountHint
    || undefined;
}

/** True when the error is one of the AUTH_SESSION_* domain failures. */
export function isSessionAuthError(error) {
  return typeof error?.code === "string" && error.code.startsWith("AUTH_SESSION_");
}

/** Coremail JSON-level authentication failure classifier. */
export function isJsonAuthFailure(data) {
  if (!data || !data.code) return false;
  const code = data.code;
  return code !== "S_OK" && (code.includes("AUTH") || code.includes("SESSION") || code.includes("EXPIRED") || code.includes("DENIED"));
}

/** Explicit HTTP-level authentication failure (redirect to login, 401, 403). */
export function isHttpAuthFailure(statusOrResponse) {
  const status = typeof statusOrResponse === "number" ? statusOrResponse : statusOrResponse?.status;
  return status === 302 || status === 401 || status === 403;
}

/** Coremail session-rejection codes reported by the lightweight health probe. */
export function isCoremailSessionRejection(code) {
  return typeof code === "string"
    && /^[A-Z][A-Z0-9_]*$/.test(code)
    && /(?:^|_)(?:AUTH|AUTHENTICATION|UNAUTHORIZED|UNAUTHENTICATED|SESSION|SID|LOGIN|LOGON|EXPIRED)(?:_|$)/.test(code);
}

/**
 * Heuristic: did the HTTP response land on a Coremail login page?
 * @param {{ finalUrl?: string, html?: string }} input
 */
export function looksLikeLoginHtml({ finalUrl = "", html = "" } = {}) {
  const url = String(finalUrl || "").toLowerCase();
  const body = String(html || "");
  const loginUrl = /\/(?:login|auth)(?:[./?]|$)/i.test(url)
    || (/\/coremail\/index\.jsp(?:[?#]|$)/i.test(url) && !/\/xt5\/index\.jsp/i.test(url));
  const loginForm = /<form[^>]*(?:login|signin|登录)/i.test(body);
  const passwordField = /name\s*=\s*["'](?:password|passwd)["']/i.test(body);
  const userField = /name\s*=\s*["'](?:uid|user|username)["']/i.test(body);
  return loginUrl || loginForm || (passwordField && userField);
}

/** Coremail JSON endpoint for a configured base URL. */
export function coremailJsonEndpoint(base) {
  return String(base).replace(/\/+$/, "") + "/s/json";
}

/**
 * Authentication page origin allow-list. Both the webmail origin and the
 * Coremail API origin are acceptable; any other page is rejected before a
 * session is extracted or probed.
 * @returns {string} the Coremail JSON endpoint used for cookie scoping
 */
export function resolveAuthCookieUrl(pageUrl, { webmailUrl, coremailApiBase } = {}) {
  const origin = URL.parse(pageUrl)?.origin;
  if (origin !== new URL(webmailUrl).origin && origin !== new URL(coremailApiBase).origin) {
    throw createAuthError("AUTH_SESSION_ORIGIN_MISMATCH", "认证页面与产品配置的 Coremail 地址不一致。");
  }
  return coremailJsonEndpoint(coremailApiBase);
}

/** Extract the Coremail sid from an authenticated page URL. */
export function parseSidFromUrl(url) {
  const match = String(url ?? "").match(/sid=([^&#]+)/);
  return match ? match[1] : null;
}

/** Auth-token expiry rule shared by ApiSession.isExpiringSoon. */
export function isSessionExpiringSoon(auth, { days = 5, now = Date.now() } = {}) {
  if (!auth?.expires) return true;
  return (auth.expires - now) < days * 86400000;
}
