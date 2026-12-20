/**
 * Auth-domain error identity. Pure error constructors shared by the
 * application use cases, the Coremail gateway and the legacy auth facades.
 * Messages never include credentials (sid, cookies, tokens).
 */

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 */
export function createAuthError(code, message, extra = {}) {
  const error = new Error(code + (message ? ": " + message : ""));
  error.code = code;
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) error[key] = value;
  }
  return error;
}

/**
 * Thrown when session recovery fails after auto-retry.
 */
export class SessionExpiredError extends Error {
  constructor(context, httpStatus, sidPrefix) {
    super("Session expired: context=" + context + " status=" + httpStatus + " sid=" + sidPrefix + "...");
    this.context = context;
    this.httpStatus = httpStatus;
    this.sidPrefix = sidPrefix;
  }
}

/**
 * Thrown when the health check could not determine whether the persisted
 * session is still good — a transport failure, an unparseable response, a
 * missing local profile. Distinct from SessionExpiredError on purpose: nothing
 * here proves the session died, so the caller must not open a browser to find
 * out.
 */
export class SessionHealthInconclusiveError extends Error {
  constructor(reason, detail, sidPrefix) {
    super(
      "Session health inconclusive: reason=" + reason +
      (detail ? " (" + detail + ")" : "") + " sid=" + sidPrefix + "...",
    );
    this.name = "SessionHealthInconclusiveError";
    this.reason = reason;
    this.detail = detail || null;
    this.sidPrefix = sidPrefix;
  }
}

export function createAccountMismatchError(message = "登录账号与当前企业身份不一致") {
  return createAuthError("AUTH_ACCOUNT_MISMATCH", message);
}
