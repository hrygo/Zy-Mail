import { assertProductProfileAvailable } from "../product-profile.js";
import { coremailFetch } from "./coremail-transport.js";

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

export function coremailJsonEndpoint(base) {
  return String(base).replace(/\/+$/, "") + "/s/json";
}

export function isCoremailSessionRejection(code) {
  return typeof code === "string"
    && /^[A-Z][A-Z0-9_]*$/.test(code)
    && /(?:^|_)(?:AUTH|AUTHENTICATION|UNAUTHORIZED|UNAUTHENTICATED|SESSION|SID|LOGIN|LOGON|EXPIRED)(?:_|$)/.test(code);
}

/**
 * Make the lightweight Coremail request used to validate a persisted session.
 * The caller decides whether a failed health check should trigger a refresh.
 */
export async function pingSession(session, options = {}) {
  const {
    fetchImpl = options.base ? globalThis.fetch : coremailFetch,
    timeoutMs = 10000,
    signal,
  } = options;

  if (!session?.sid || !session?.cookieString) {
    return result({ ok: false, reason: "missing-session" });
  }

  let base = options.base;
  if (!base) {
    try { base = assertProductProfileAvailable().coremailApiBase; }
    catch (error) {
      return result({ ok: false, reason: "profile-unavailable", code: error.code || "PROFILE_UNAVAILABLE", errorMessage: error.message });
    }
  }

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
