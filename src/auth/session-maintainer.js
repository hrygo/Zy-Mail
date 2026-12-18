import { setTimeout as delay } from "node:timers/promises";
import { loadSession, refreshSession } from "./browser-session.js";
import { withBrowserLock } from "./browser-lock.js";
import { pingSession } from "./session-health.js";

const RETRY_DELAY_MS = 1000;

function isTransientProbeFailure(result) {
  return result?.reason === "request-error" || result?.reason === "invalid-response";
}

export async function ensureBackgroundSession({
  load = loadSession,
  ping = pingSession,
  refresh = refreshSession,
  lock = withBrowserLock,
  wait = delay,
  now = () => new Date().toISOString(),
  signal,
} = {}) {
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

  // A short retry can recover a read-only probe without delaying sync by a full heartbeat.
  const probe = async (session) => {
    signal?.throwIfAborted();
    const health = await ping(session, { signal });
    signal?.throwIfAborted();
    if (!isTransientProbeFailure(health) || health.status === 429) return health;
    await wait(RETRY_DELAY_MS, undefined, { signal });
    return ping(session, { signal });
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
      timeoutMs: 2000,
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
    const status = isTransientProbeFailure(error) ? "network-error" : "refresh-failed";
    return failure(status, error instanceof Error ? error.message : String(error));
  }
}
