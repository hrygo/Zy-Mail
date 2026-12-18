function sessionLabel(session) {
  return session?.sid ? session.sid.slice(0, 12) + "..." : "unknown";
}

function healthDetail(health) {
  return health?.code || health?.reason || "unknown";
}

/**
 * Run one keepalive cycle without owning session loading or browser refresh.
 * Those dependencies are injected so the scheduling behavior is testable.
 */
export async function runKeepalive({
  session,
  ping,
  refresh,
  verbose = false,
  log = (...args) => console.log(...args),
  error = (...args) => console.error(...args),
}) {
  if (!session || !session.sid) {
    log("[keepalive] No persisted session — attempting initial login.");
    const ok = await refresh();
    return { exitCode: ok ? 0 : 1, status: ok ? "initial-refresh" : "initial-refresh-failed" };
  }

  const health = await ping(session);
  if (health === true || health?.ok === true) {
    if (verbose) log("[keepalive] OK (sid:" + sessionLabel(session) + ")");
    return { exitCode: 0, status: "alive" };
  }

  // Transient network failures (offline/DNS/timeout) must not be mistaken for
  // session expiry: launching a full Playwright login every 60s while the
  // network is down would open a browser storm (and possibly re-trigger 2FA).
  // pingSession reports these as reason "request-error"; skip the refresh and
  // let the next patrol/daily handle it once connectivity returns.
  if (health?.reason === "request-error") {
    error(
      "[keepalive] Network error (offline/timeout/DNS) — skipping refresh (sid:" + sessionLabel(session) + "): " +
      (health.errorMessage || healthDetail(health))
    );
    return { exitCode: 1, status: "network-error" };
  }

  // Only an explicit Coremail rejection proves the session is dead. Every
  // other failure means "cannot tell": a product profile that is not installed,
  // a response that did not parse (captive portal, proxy), a half-formed
  // session. Treating those as expiry turns a local configuration gap into a
  // full Playwright login every 60 seconds — the same browser storm (and
  // possible 2FA re-trigger) the network-error guard above exists to prevent.
  // This matches session-maintainer, which also refreshes on "api-rejected"
  // alone.
  if (health?.reason !== "api-rejected") {
    error(
      "[keepalive] Health check inconclusive (" + healthDetail(health) +
      ") — skipping refresh (sid:" + sessionLabel(session) + "): " +
      (health?.errorMessage || "")
    );
    return { exitCode: 1, status: "health-inconclusive" };
  }

  error(
    "[keepalive] EXPIRED (sid:" + sessionLabel(session) + ") — " +
    "health=" + healthDetail(health) + "; attempting silent refresh..."
  );
  const ok = await refresh();
  return { exitCode: ok ? 0 : 1, status: ok ? "refreshed" : "refresh-failed" };
}
