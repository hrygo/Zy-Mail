import { setTimeout as delay } from "node:timers/promises";
import { loadSession, refreshSession, saveSession } from "./browser-session.js";
import { withBrowserLock } from "./browser-lock.js";
import { pingSession } from "./session-health.js";

const RETRY_DELAY_MS = 1000;
const WAKE_RETRY_DELAYS_MS = [1500, 3000, 5000];
const LOCK_TIMEOUT_MS = 10000;

// The native AuthBroker answers 409 AUTH_INTERACTIVE_REQUIRED when the OS
// WebView cookie store cannot silently renew the session. That is an explicit
// hand-off to interactive login, not a transient refresh failure: retrying it
// every heartbeat cannot succeed, and reporting it as `refresh-failed` made the
// status card claim the saved session was broken even when it was still valid.
const INTERACTIVE_REQUIRED_CODES = new Set([
  "AUTH_INTERACTIVE_REQUIRED",
  "AUTH_INTERACTIVE_IN_PROGRESS",
  "PLAYWRIGHT_DISABLED_IN_DESKTOP",
  // The silent refresh harvested cookies from the OS WebView store, but the
  // Coremail API rejected them (or the identity no longer matches). Retrying
  // the same silent path every minute cannot succeed; the user must sign in
  // again. Without these the card kept reporting a generic refresh failure.
  "AUTH_SESSION_API_VERIFY_FAILED",
  "AUTH_SESSION_INVALID",
  "AUTH_ACCOUNT_MISMATCH",
]);
const TRANSIENT_REFRESH_CODES = new Set(["AUTH_NETWORK_UNREACHABLE", "AUTH_TIMEOUT"]);

function classifyRefreshFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  if (INTERACTIVE_REQUIRED_CODES.has(code)) return "interactive-required";
  if (TRANSIENT_REFRESH_CODES.has(code)) return "network-error";
  return "refresh-failed";
}

function isTransientProbeFailure(result) {
  return result?.reason === "request-error" || result?.reason === "invalid-response";
}

export async function ensureBackgroundSession({
  load = loadSession,
  ping = pingSession,
  refresh = refreshSession,
  persist,
  lock = withBrowserLock,
  wait = delay,
  now = () => new Date().toISOString(),
  wakeRecovery = false,
  signal,
} = {}) {
  const persistCookies = persist === undefined
    ? (load === loadSession ? saveSession : null)
    : persist;
  let attemptedAt = now();
  let session = load();
  const hasSession = Boolean(session?.sid && session?.cookieString);
  const success = (status) => ({ ok: true, status, attemptedAt });
  const failure = (status, error) => ({ ok: false, status, attemptedAt, error });
  const superseded = () => ({ ok: false, status: "superseded", attemptedAt });
  const isCurrent = () => {
    const saved = load();
    return saved?.sid === session?.sid
      && saved?.cookieString === session?.cookieString
      && saved?.savedAt === session?.savedAt;
  };

  // Persist rolling Set-Cookie renewals returned by healthy Coremail probes.
  const buildProbeOptions = (targetSession) => {
    if (typeof persistCookies !== "function") return { signal };
    return {
      signal,
      onCookiesUpdated(updated) {
        if (!isCurrent()) return;
        const nextRecord = {
          ...targetSession,
          sid: updated.sid || targetSession.sid,
          cookieString: updated.cookieString,
        };
        persistCookies(nextRecord);
        const reloaded = load();
        if (reloaded?.sid && reloaded?.cookieString) {
          session = reloaded;
        }
      },
    };
  };

  // A short retry recovers transient read-only probe failures. After OS wake,
  // allow a multi-step backoff while Wi-Fi/VPN reconnects before concluding.
  const retryDelays = wakeRecovery ? WAKE_RETRY_DELAYS_MS : [RETRY_DELAY_MS];
  const probe = async (targetSession) => {
    signal?.throwIfAborted();
    let health = await ping(targetSession, buildProbeOptions(targetSession));
    signal?.throwIfAborted();
    for (const backoffMs of retryDelays) {
      if (!isTransientProbeFailure(health) || health.status === 429) return health;
      await wait(backoffMs, undefined, { signal });
      health = await ping(targetSession, buildProbeOptions(targetSession));
      signal?.throwIfAborted();
    }
    return health;
  };

  if (hasSession) {
    const health = await probe(session);
    if (!isCurrent()) return superseded();
    if (health?.ok === true || health === true) return success("alive");
    if (health?.reason !== "api-rejected") {
      return failure("network-error", health?.errorMessage || health?.reason || "network error");
    }
  }

  try {
    const fresh = await lock(() => {
      signal?.throwIfAborted();
      return isCurrent() ? refresh({ interactive: false, timeoutMs: 30000 }) : null;
    }, {
      timeoutMs: LOCK_TIMEOUT_MS,
      label: "webui-session-refresh",
    });
    if (fresh === null) return superseded();
    session = fresh;
    // The refresh has already published and recorded a verified session. Give
    // the subsequent probe its own start time so it can report newer evidence.
    attemptedAt = now();
    const health = await probe(session);
    if (!isCurrent()) return superseded();
    if (health?.ok) return success(hasSession ? "refreshed" : "initial-refresh");
    if (isTransientProbeFailure(health)) {
      return failure("network-error", health.errorMessage || health.reason);
    }
    return failure("refresh-invalid", health?.code || health?.reason || "validation failed");
  } catch (error) {
    if (!isCurrent()) return superseded();
    const status = isTransientProbeFailure(error) ? "network-error" : classifyRefreshFailure(error);
    return failure(status, error instanceof Error ? error.message : String(error));
  }
}
