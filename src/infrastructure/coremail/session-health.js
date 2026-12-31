/**
 * Lightweight Coremail session-health probe. This is the infrastructure
 * implementation of the health side of CoremailGatewayPort; the base URL and
 * fetch implementation are injected by the caller.
 */
import {
  coremailJsonEndpoint,
  isCoremailSessionRejection,
  mergeSetCookiesIntoHeader,
} from "../../domain/auth/session.js";

export { coremailJsonEndpoint, isCoremailSessionRejection };

const PING_BODY = {
  fid: 1,
  start: 0,
  limit: 1,
  mode: "count",
  order: "receivedDate",
  desc: true,
  returnTotal: true,
  summaryWindowSize: 1,
  skipLockedFolders: false,
  mboxa: "",
  topFirst: true,
  filter: {},
  filterFlags: {},
};

function result({ ok, reason, code = null, status = null, errorMessage = null }) {
  return { ok, reason, code, status, errorMessage };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {object|null} session
 * @param {{ base?: string, resolveBase?: () => string, fetchImpl?: Function, defaultFetch?: Function, timeoutMs?: number, signal?: AbortSignal }} [options]
 */
export async function pingSession(session, options = {}) {
  const {
    timeoutMs = 10000,
    signal,
  } = options;

  if (!session?.sid || !session?.cookieString) {
    return result({ ok: false, reason: "missing-session" });
  }

  let base = options.base;
  if (!base && typeof options.resolveBase === "function") {
    try { base = options.resolveBase(); }
    catch (error) {
      return result({ ok: false, reason: "profile-unavailable", code: error.code || "PROFILE_UNAVAILABLE", errorMessage: error.message });
    }
  }
  if (!base) {
    return result({ ok: false, reason: "profile-unavailable", code: "PROFILE_UNAVAILABLE", errorMessage: "A Coremail API base URL is required" });
  }

  const fetchImpl = options.fetchImpl ?? (options.base ? globalThis.fetch : (options.defaultFetch ?? globalThis.fetch));
  const normalizedBase = String(base).replace(/\/+$/, "");
  const url = coremailJsonEndpoint(normalizedBase) + "?sid=" + encodeURIComponent(session.sid)
    + "&func=" + encodeURIComponent("mbox:listMessages");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cookie": session.cookieString,
        "Referer": normalizedBase + "/XT5/index.jsp?sid=" + encodeURIComponent(session.sid),
      },
      body: JSON.stringify(PING_BODY),
      signal: requestSignal,
    });

    const status = response?.status ?? null;
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (status === 401) return result({ ok: false, reason: "api-rejected", status });
      return result({
        ok: false,
        reason: "invalid-response",
        status,
        errorMessage: errorMessage(error),
      });
    }

    const code = typeof data?.code === "string" ? data.code : null;
    const successful = Number.isInteger(status) && status >= 200 && status < 300;
    if (successful && code === "S_OK") {
      if (typeof options.onCookiesUpdated === "function") {
        const setCookies = typeof response?.headers?.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : [response?.headers?.get?.("set-cookie")].filter(Boolean);
        if (setCookies.length > 0) {
          const merged = mergeSetCookiesIntoHeader(session.cookieString, setCookies);
          if (merged.changed && merged.cookieString) {
            try {
              options.onCookiesUpdated({
                sid: merged.sid || session.sid,
                cookieString: merged.cookieString,
              });
            } catch { /* cookie persistence failure must not invalidate a live probe */ }
          }
        }
      }
      return result({ ok: true, reason: "ok", code, status });
    }
    if (status === 401 || ((successful || status === 403) && isCoremailSessionRejection(code))) {
      return result({ ok: false, reason: "api-rejected", code, status });
    }
    return result({
      ok: false,
      reason: "request-error",
      code,
      status,
      errorMessage: successful ? "Coremail did not confirm session health" : "Coremail returned an unsuccessful HTTP status",
    });
  } catch (error) {
    return result({
      ok: false,
      reason: "request-error",
      errorMessage: errorMessage(error),
    });
  } finally {
    clearTimeout(timer);
  }
}
