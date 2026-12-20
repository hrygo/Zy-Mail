/**
 * Session import use case (application layer).
 *
 * Orchestrates the verified-session boundary:
 *   1. stage the candidate session through the injected store port
 *   2. read the candidate back and compare identity
 *   3. prove it against the Coremail health probe
 *   4. publish it atomically, then record the verified sync state in SQLite
 *      via `recordVerifiedSessionState(db)` (best-effort, never blocks login)
 *
 * All I/O is injected (store, probe, database, filesystem predicate) so this
 * module stays inside the application dependency rules.
 */
import {
  hasRequiredSessionFields,
  isSameSession,
  isSessionAuthError,
  resolveAuthCookieUrl,
} from "../../domain/auth/session.js";
import { createAuthError } from "../../domain/auth/errors.js";

export const SESSION_RETRY_HINT = "请重新运行 `zy-mail login` 重试，并在终端出现“Session 已验证保存”前不要关闭浏览器。";

/**
 * Origin policy for the Coremail auth page / cookie scoping.
 * @param {{ getProfile: () => { webmail_url: string, coremail_api_base: string } }} options
 */
export function createCoremailBrowserCookieUrl({ getProfile }) {
  return function coremailBrowserCookieUrl(pageUrl) {
    const { webmailUrl, coremailApiBase } = normalizeProfile(getProfile());
    return resolveAuthCookieUrl(pageUrl, { webmailUrl, coremailApiBase });
  };
}

function normalizeProfile(profile) {
  if (!profile) return {};
  return {
    webmailUrl: profile.webmailUrl ?? profile.webmail_url,
    coremailApiBase: profile.coremailApiBase ?? profile.coremail_api_base,
  };
}

/**
 * @param {{
 *   createCandidate: (session: object) => { read: () => object|null, publish: () => void, dispose: () => void },
 *   pingSession: (session: object, options?: { signal?: AbortSignal }) => Promise<{ ok: boolean, reason?: string, code?: string }>,
 *   recordVerifiedSessionState: (db: object, state: { attemptedAt: string }) => void,
 *   getDb: (dbPath: string) => object,
 *   existsSync: (path: string) => boolean,
 *   defaultDbPath?: string|null,
 * }} dependencies
 */
export function createSessionImportUseCase(dependencies) {
  const {
    createCandidate: defaultCreateCandidate,
    pingSession: defaultPingSession,
    recordVerifiedSessionState,
    getDb,
    existsSync,
    defaultDbPath = null,
  } = dependencies ?? {};

  /**
   * Read back and verify a staged browser Session before replacing the active file.
   *
   * The returned value is the copy read from disk, not the in-memory input. This
   * keeps callers from closing the authentication browser before the durable
   * Session has passed the same API boundary used by the mail pipeline.
   */
  return async function persistAndVerifySession(session, options = {}) {
    const {
      createCandidate = defaultCreateCandidate,
      pingSessionImpl = defaultPingSession,
      db = null,
      dbPath = defaultDbPath,
      signal,
      now = () => new Date().toISOString(),
    } = options;

    signal?.throwIfAborted();
    if (!hasRequiredSessionFields(session)) {
      throw createAuthError("AUTH_SESSION_INVALID", `未提取到完整的 Coremail Session。${SESSION_RETRY_HINT}`);
    }

    let candidate;
    let phase = "persist";
    try {
      candidate = createCandidate(session);

      phase = "readback";
      const persisted = candidate.read();
      if (!isSameSession(session, persisted)) {
        throw createAuthError("AUTH_SESSION_READBACK_FAILED", `Session 写入后回读内容不一致。${SESSION_RETRY_HINT}`);
      }

      phase = "api";
      signal?.throwIfAborted();
      const probe = await pingSessionImpl(persisted, { signal });
      signal?.throwIfAborted();
      if (!probe?.ok) {
        const error = createAuthError("AUTH_SESSION_API_VERIFY_FAILED", `保存的 Session 未通过 Coremail API 验证。${SESSION_RETRY_HINT}`);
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
      throw createAuthError(code, message);
    } finally {
      try { candidate?.dispose(); } catch { /* do not replace the safe receipt with cleanup details */ }
    }
  };
}

export { normalizeAccountEmail } from "../../domain/auth/session.js";
