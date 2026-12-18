/**
 * Reply-target binding for the legacy `send` path.
 *
 * A threaded send must prove the RFC Message-ID of the exact target BEFORE any
 * irreversible write.  The target can disappear server-side (the caller may
 * have deleted the original) or its identity can change.  Both cases are
 * recoverable and actionable for the caller, and neither is a generic
 * `SEND_FAILED`.  This module is intentionally free of DB access and of any
 * `sendMail` call so it can be unit-tested without Coremail.
 */
import { classifyMessageIdentity } from "./message-identity.js";

export class SendTargetError extends Error {
  constructor(code, message, { retryable = false, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "SendTargetError";
    this.code = code;
    this.retryable = retryable;
  }
}

export const REPLY_TARGET_ERROR_CODES = new Set([
  "REPLY_TARGET_UNAVAILABLE",
  "REPLY_TARGET_CHANGED",
]);

export function isReplyTargetError(error) {
  return error instanceof SendTargetError
    || REPLY_TARGET_ERROR_CODES.has(String(error?.code || ""));
}

/**
 * Build the uniform agent-result fields for a reply-target failure.
 *
 * Kept as a pure function so the `needs_user_action` status, the
 * `remote_write: false` guarantee and the actionable `next_action` are
 * covered by executable tests instead of a source-text assertion.
 */
export function buildReplyTargetFailure({ error, mode = null, replyTo = null } = {}) {
  return {
    status: "needs_user_action",
    code: String(error?.code || "REPLY_TARGET_UNAVAILABLE"),
    message: String(error?.message || "reply target is unavailable")
      .replace(/\s+/g, " ")
      .slice(0, 300),
    data: {
      mode,
      reply_to: replyTo,
      suggested_mode: "new",
    },
    sideEffects: {
      localRead: true,
      remoteRead: true,
      localWrite: false,
      remoteWrite: false,
    },
    nextAction: { code: "USE_NEW_MODE_OR_REFRESH_TARGET" },
    retryable: Boolean(error?.retryable),
  };
}

/**
 * Read and bind the exact reply target.
 *
 * @param {object} options
 * @param {{readMessage: (mid: string) => Promise<object>}} options.session
 * @param {string} options.replyTo Coremail `api_mid` of the original message.
 * @param {string|null} [options.expectedMessageId] RFC Message-ID known
 *   locally.  Blank and `synthetic-` values are treated as "no usable local
 *   identity" and never as a mismatch.
 * @returns {Promise<object>} the read-back target message.
 */
export async function readBoundReplyTarget({
  session,
  replyTo,
  expectedMessageId = null,
} = {}) {
  const mid = String(replyTo || "").trim();
  if (!mid) {
    throw new SendTargetError(
      "REPLY_TARGET_UNAVAILABLE",
      "原邮件已无法定位，未发送本次操作；请确认目标仍存在，或改用新邮件模式发送",
    );
  }
  if (!session || typeof session.readMessage !== "function") {
    throw new SendTargetError(
      "REPLY_TARGET_UNAVAILABLE",
      "原邮件暂时无法读取，未发送本次操作；请确认目标仍存在，或改用新邮件模式发送",
      { retryable: true },
    );
  }

  let target;
  try {
    target = await session.readMessage(mid);
  } catch (error) {
    throw new SendTargetError(
      "REPLY_TARGET_UNAVAILABLE",
      "原邮件已无法读取，未发送本次操作；请确认目标仍存在，或改用新邮件模式发送",
      { cause: error },
    );
  }

  const actualMessageId = String(target?.messageId || "").trim();
  if (!actualMessageId) {
    throw new SendTargetError(
      "REPLY_TARGET_UNAVAILABLE",
      "原邮件身份无法确认，未发送本次操作；请改用新邮件模式发送或重新选择回复目标",
    );
  }

  // A synthetic local id is a dedup key, not an RFC Message-ID, so it can
  // never prove the target changed.  See message-identity.js.
  if (classifyMessageIdentity(expectedMessageId, actualMessageId) === "changed") {
    throw new SendTargetError(
      "REPLY_TARGET_CHANGED",
      "原邮件身份已变化，未发送本次操作；请重新读取原邮件后再决定回复或改用新邮件模式",
    );
  }

  return target;
}
