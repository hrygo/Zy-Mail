import assert from "node:assert/strict";
import test from "node:test";

import { persistAndVerifySession } from "../src/auth/session-verification.js";

const session = { sid: "sid-for-test", cookieString: "coremail_sid=sid-for-test", auth: null };
const readback = { ...session, savedAt: "2026-08-27T00:00:00.000Z" };

function candidateFixture({ stored = readback, live = null, publishError = null } = {}) {
  let staged = null;
  let disposed = false;
  let published = 0;
  return {
    createCandidate(value) {
      staged = value;
      return {
        read: () => stored,
        publish() {
          if (publishError) throw publishError;
          live = stored;
          published += 1;
        },
        dispose() { disposed = true; },
      };
    },
    observe() { return { staged, live, disposed, published }; },
  };
}

test("persistAndVerifySession publishes the read-back candidate after API verification", async () => {
  const fixture = candidateFixture();
  const persisted = await persistAndVerifySession(session, {
    createCandidate: fixture.createCandidate,
    pingSessionImpl: async (value) => {
      assert.equal(value, readback);
      assert.equal(fixture.observe().live, null);
      return { ok: true };
    },
  });

  assert.equal(persisted, readback);
  assert.deepEqual(fixture.observe(), { staged: session, live: readback, disposed: true, published: 1 });
});

test("persistAndVerifySession rejects and disposes a mismatched read-back candidate", async () => {
  const fixture = candidateFixture({ stored: { sid: "other-sid", cookieString: "other-cookie" } });
  let probes = 0;
  await assert.rejects(
    () => persistAndVerifySession(session, {
      createCandidate: fixture.createCandidate,
      pingSessionImpl: async () => { probes += 1; return { ok: true }; },
    }),
    (error) => error.code === "AUTH_SESSION_READBACK_FAILED"
      && !error.message.includes(session.sid)
      && !error.message.includes(session.cookieString),
  );

  assert.equal(probes, 0);
  assert.deepEqual(fixture.observe(), { staged: session, live: null, disposed: true, published: 0 });
});

test("persistAndVerifySession preserves the previous session when the Coremail probe rejects the candidate", async () => {
  const previous = { sid: "old-sid", cookieString: "coremail_sid=old-sid", savedAt: "2026-01-01T00:00:00.000Z" };
  const fixture = candidateFixture({ live: previous });
  await assert.rejects(
    () => persistAndVerifySession(session, {
      createCandidate: fixture.createCandidate,
      pingSessionImpl: async () => ({ ok: false, reason: "api-rejected", code: "FA_INVALID_SESSION" }),
    }),
    (error) => error.code === "AUTH_SESSION_API_VERIFY_FAILED"
      && !error.message.includes(session.sid)
      && !error.message.includes(session.cookieString),
  );
  assert.deepEqual(fixture.observe(), { staged: session, live: previous, disposed: true, published: 0 });
});

test("persistAndVerifySession leaves the active path empty when a first-time Coremail probe fails", async () => {
  const fixture = candidateFixture();
  await assert.rejects(
    () => persistAndVerifySession(session, {
      createCandidate: fixture.createCandidate,
      pingSessionImpl: async () => ({ ok: false, reason: "request-error" }),
    }),
    (error) => error.code === "AUTH_SESSION_API_VERIFY_FAILED",
  );
  assert.deepEqual(fixture.observe(), { staged: session, live: null, disposed: true, published: 0 });
});

test("persistAndVerifySession reports a safe persistence error if staging fails", async () => {
  const internalError = Object.assign(new Error("write failed at /Users/private/session"), { code: "EACCES" });
  await assert.rejects(
    () => persistAndVerifySession(session, { createCandidate: () => { throw internalError; } }),
    (error) => error.code === "AUTH_SESSION_PERSIST_FAILED"
      && !error.message.includes("EACCES")
      && !error.message.includes("/Users/private/session"),
  );
});

test("persistAndVerifySession cleans up its candidate when publishing fails", async () => {
  const previous = { sid: "old-sid", cookieString: "coremail_sid=old-sid" };
  const fixture = candidateFixture({ live: previous, publishError: new Error("destination busy") });
  await assert.rejects(
    () => persistAndVerifySession(session, {
      createCandidate: fixture.createCandidate,
      pingSessionImpl: async () => ({ ok: true }),
    }),
    (error) => error.code === "AUTH_SESSION_PERSIST_FAILED",
  );
  assert.deepEqual(fixture.observe(), { staged: session, live: previous, disposed: true, published: 0 });
});

test("persistAndVerifySession rejects an incomplete extracted Session", async () => {
  await assert.rejects(
    () => persistAndVerifySession({ sid: "sid-only", cookieString: "" }, {
      createCandidate: () => { throw new Error("must not stage"); },
    }),
    (error) => error.code === "AUTH_SESSION_INVALID",
  );
});
