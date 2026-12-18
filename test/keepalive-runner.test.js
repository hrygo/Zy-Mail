import test from "node:test";
import assert from "node:assert/strict";
import { runKeepalive } from "../src/auth/keepalive-runner.js";

const session = { sid: "sid-test", cookieString: "coremail_sid=sid-test" };

function captureOutput() {
  const output = { log: [], error: [] };
  return {
    output,
    log: (...args) => output.log.push(args.join(" ")),
    error: (...args) => output.error.push(args.join(" ")),
  };
}

test("runKeepalive keeps a healthy scheduled run silent by default", async () => {
  const captured = captureOutput();
  const result = await runKeepalive({
    session,
    ping: async () => ({ ok: true, reason: "ok" }),
    refresh: async () => { throw new Error("refresh should not run"); },
    ...captured,
  });

  assert.deepEqual(result, { exitCode: 0, status: "alive" });
  assert.deepEqual(captured.output, { log: [], error: [] });
});

test("runKeepalive emits the healthy line only in verbose mode", async () => {
  const captured = captureOutput();
  const result = await runKeepalive({
    session,
    ping: async () => ({ ok: true, reason: "ok" }),
    refresh: async () => { throw new Error("refresh should not run"); },
    verbose: true,
    ...captured,
  });

  assert.deepEqual(result, { exitCode: 0, status: "alive" });
  assert.deepEqual(captured.output.error, []);
  assert.match(captured.output.log[0], /\[keepalive\] OK \(sid:sid-test\.\.\.\)/);
});

test("runKeepalive refreshes an expired session and preserves the exit status", async () => {
  const captured = captureOutput();
  let refreshes = 0;
  const result = await runKeepalive({
    session,
    ping: async () => ({ ok: false, reason: "api-rejected", code: "FA_INVALID_SESSION" }),
    refresh: async () => { refreshes++; return true; },
    ...captured,
  });

  assert.deepEqual(result, { exitCode: 0, status: "refreshed" });
  assert.equal(refreshes, 1);
  assert.match(captured.output.error[0], /EXPIRED .*FA_INVALID_SESSION/);
});

test("runKeepalive never refreshes on transient network errors (offline/timeout/DNS)", async () => {
  const captured = captureOutput();
  let refreshes = 0;
  const result = await runKeepalive({
    session,
    ping: async () => ({ ok: false, reason: "request-error", errorMessage: "fetch failed" }),
    refresh: async () => { refreshes++; return true; },
    ...captured,
  });

  assert.deepEqual(result, { exitCode: 1, status: "network-error" });
  assert.equal(refreshes, 0);
  assert.match(captured.output.error[0], /Network error/);
  assert.match(captured.output.error[0], /fetch failed/);
});

test("runKeepalive never refreshes when the health check is inconclusive rather than a rejection", async () => {
  // Only an explicit Coremail rejection proves the session is dead. Every other
  // pingSession failure means "cannot tell", and treating those as expiry opens
  // a full Playwright login on every scheduled run — the browser storm the
  // network-error case above already guards against. session-maintainer has
  // always used this policy; keepalive must agree.
  const inconclusive = [
    { reason: "profile-unavailable", code: "PROFILE_UNAVAILABLE", errorMessage: "private product profile is not installed" },
    { reason: "invalid-response", code: null, errorMessage: "not json" },
    { reason: "missing-session", code: null, errorMessage: null },
  ];

  for (const health of inconclusive) {
    const captured = captureOutput();
    let refreshes = 0;
    const result = await runKeepalive({
      session,
      ping: async () => ({ ok: false, ...health }),
      refresh: async () => { refreshes++; return true; },
      ...captured,
    });

    assert.deepEqual(result, { exitCode: 1, status: "health-inconclusive" }, `reason=${health.reason}`);
    assert.equal(refreshes, 0, `reason=${health.reason} must not trigger a browser refresh`);
    assert.match(captured.output.error[0], /Health check inconclusive/);
  }
});

test("runKeepalive attempts initial refresh when no session is persisted", async () => {
  const captured = captureOutput();
  let refreshes = 0;
  const result = await runKeepalive({
    session: null,
    ping: async () => { throw new Error("ping should not run"); },
    refresh: async () => { refreshes++; return false; },
    ...captured,
  });

  assert.deepEqual(result, { exitCode: 1, status: "initial-refresh-failed" });
  assert.equal(refreshes, 1);
  assert.match(captured.output.log[0], /No persisted session/);
});
