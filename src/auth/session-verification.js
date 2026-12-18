import { existsSync } from "node:fs";
import { createSessionCandidate } from "./session-store.js";
import { coremailJsonEndpoint, pingSession } from "./session-health.js";
import { getDb, recordVerifiedSessionState } from "../db/index.js";
import { paths } from "../paths.js";
import { assertProductProfileAvailable } from "../product-profile.js";

const SESSION_RETRY_HINT = "请重新运行 `zy-mail login` 重试，并在终端出现“Session 已验证保存”前不要关闭浏览器。";

function authError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

export function coremailBrowserCookieUrl(pageUrl) {
  const { webmailUrl, coremailApiBase } = assertProductProfileAvailable();
  const origin = URL.parse(pageUrl)?.origin;
  if (origin !== new URL(webmailUrl).origin && origin !== new URL(coremailApiBase).origin) {
    throw authError("AUTH_SESSION_ORIGIN_MISMATCH", "认证页面与产品配置的 Coremail 地址不一致。");
  }
  return coremailJsonEndpoint(coremailApiBase);
}

function hasRequiredFields(session) {
  return typeof session?.sid === "string"
    && session.sid.trim().length > 0
    && typeof session?.cookieString === "string"
    && session.cookieString.trim().length > 0;
}

function sameSession(left, right) {
  return hasRequiredFields(left)
    && hasRequiredFields(right)
    && left.sid === right.sid
    && left.cookieString === right.cookieString;
}

function isSessionAuthError(error) {
  return typeof error?.code === "string" && error.code.startsWith("AUTH_SESSION_");
}

/**
 * Read back and verify a staged browser Session before replacing the active file.
 *
 * The returned value is the copy read from disk, not the in-memory input. This
 * keeps callers from closing the authentication browser before the durable
 * Session has passed the same API boundary used by the mail pipeline.
 */
export async function persistAndVerifySession(session, options = {}) {
  const {
    createCandidate = createSessionCandidate,
    pingSessionImpl = pingSession,
    db = null,
    dbPath = paths.db,
    signal,
    now = () => new Date().toISOString(),
  } = options;

  signal?.throwIfAborted();
  if (!hasRequiredFields(session)) {
    throw authError("AUTH_SESSION_INVALID", `未提取到完整的 Coremail Session。${SESSION_RETRY_HINT}`);
  }

  let candidate;
  let phase = "persist";
  try {
    candidate = createCandidate(session);

    phase = "readback";
    const persisted = candidate.read();
    if (!sameSession(session, persisted)) {
      throw authError("AUTH_SESSION_READBACK_FAILED", `Session 写入后回读内容不一致。${SESSION_RETRY_HINT}`);
    }

    phase = "api";
    signal?.throwIfAborted();
    const probe = await pingSessionImpl(persisted, { signal });
    signal?.throwIfAborted();
    if (!probe?.ok) {
      const error = authError("AUTH_SESSION_API_VERIFY_FAILED", `保存的 Session 未通过 Coremail API 验证。${SESSION_RETRY_HINT}`);
      error.reason = probe?.reason || null;
      error.apiCode = probe?.code || null;
      throw error;
    }

    phase = "persist";
    candidate.publish();
    const publishedAt = now();

    try {
      const targetDb = db || (dbPath && existsSync(dbPath) ? getDb(dbPath) : null);
      if (targetDb) {
        recordVerifiedSessionState(targetDb, { attemptedAt: publishedAt });
      }
    } catch {
      // Best-effort sync state update; never fail login/refresh if DB is absent or locked.
    }

    return persisted;
  } catch (error) {
    signal?.throwIfAborted();
    if (isSessionAuthError(error)) throw error;
    const messages = {
      persist: ["AUTH_SESSION_PERSIST_FAILED", `Session 写入本机失败。${SESSION_RETRY_HINT}`],
      readback: ["AUTH_SESSION_READBACK_FAILED", `Session 写入后无法回读校验。${SESSION_RETRY_HINT}`],
      api: ["AUTH_SESSION_API_VERIFY_FAILED", `保存的 Session 未通过 Coremail API 验证。${SESSION_RETRY_HINT}`],
    };
    const [code, message] = messages[phase];
    throw authError(code, message);
  } finally {
    try { candidate?.dispose(); } catch { /* do not replace the safe receipt with cleanup details */ }
  }
}
