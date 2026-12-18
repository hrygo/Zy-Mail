import assert from "node:assert/strict";
import test from "node:test";

import { ApiSession, SessionHealthInconclusiveError } from "../src/auth/api-session.js";
import { saveSession } from "../src/auth/session-store.js";

const PERSISTED = { sid: "persisted-sid-abcdef012345", cookieString: "CoremailSid=persisted", auth: {} };

function withPersistedSession() {
  saveSession(PERSISTED);
  const session = new ApiSession();
  // A browser launch is the failure mode under test. Replace the whole
  // refresh path so any attempt is counted — a real Playwright login must
  // never start inside a unit test.
  const state = { browserLaunches: 0 };
  session._safeRefresh = async () => {
    state.browserLaunches += 1;
    return { sid: "fresh-sid-999999999999", cookieString: "CoremailSid=fresh", auth: {} };
  };
  return { session, state };
}

test("ApiSession.init opens no browser when the health check is inconclusive", async () => {
  // A transport failure or an unparseable response proves nothing about the
  // session. Refreshing on those opens a Playwright login per attempt — the
  // storm keepalive-runner refuses to create — while _validate() itself
  // already logged these as "not auth failure".
  const inconclusive = [
    { ok: false, reason: "request-error", errorMessage: "fetch failed" },
    { ok: false, reason: "invalid-response", errorMessage: "not json" },
  ];

  for (const health of inconclusive) {
    const { session, state } = withPersistedSession();
    await assert.rejects(
      () => session.init({ ping: async () => health }),
      (error) => {
        assert.ok(error instanceof SessionHealthInconclusiveError, `reason=${health.reason}`);
        assert.equal(error.reason, health.reason);
        // Distinct from expiry: nothing claimed the session died.
        assert.notEqual(error.name, "SessionExpiredError");
        return true;
      },
    );
    assert.equal(state.browserLaunches, 0, `reason=${health.reason} must not open a browser`);
  }
});

test("ApiSession.init still refreshes when Coremail explicitly rejects the session", async () => {
  const { session, state } = withPersistedSession();
  await session.init({
    ping: async () => ({ ok: false, reason: "api-rejected", code: "FA_INVALID_SESSION" }),
  });
  assert.equal(state.browserLaunches, 1);
  assert.equal(session.sid, "fresh-sid-999999999999");
});

test("ApiSession.init returns without a browser when the persisted session is healthy", async () => {
  const { session, state } = withPersistedSession();
  await session.init({ ping: async () => ({ ok: true, reason: "ok", code: "S_OK" }) });
  assert.equal(state.browserLaunches, 0);
  assert.equal(session.sid, PERSISTED.sid);
});

