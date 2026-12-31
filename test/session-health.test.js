import test from "node:test";
import assert from "node:assert/strict";
import { pingSession } from "../src/auth/session-health.js";
import { mergeSetCookiesIntoHeader } from "../src/domain/auth/session.js";

const session = { sid: "sid-test", cookieString: "coremail_sid=sid-test" };

test("pingSession accepts Coremail S_OK and sends the shared lightweight request", async () => {
  let request;
  const result = await pingSession(session, {
    base: "https://example.test/",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { status: 200, json: async () => ({ code: "S_OK" }) };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, "ok");
  assert.equal(request.url, "https://example.test/s/json?sid=sid-test&func=mbox%3AlistMessages");
  assert.deepEqual(JSON.parse(request.options.body), {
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
  });
});

test("pingSession reports missing session without making a request", async () => {
  let calls = 0;
  const result = await pingSession(null, { fetchImpl: async () => { calls++; } });

  assert.deepEqual(result, {
    ok: false,
    reason: "missing-session",
    code: null,
    status: null,
    errorMessage: null,
  });
  assert.equal(calls, 0);
});

test("pingSession reports Coremail rejection and request errors structurally", async () => {
  const rejected = await pingSession(session, {
    base: "https://example.test/",
    fetchImpl: async () => ({ status: 200, json: async () => ({ code: "FA_INVALID_SESSION" }) }),
  });
  assert.deepEqual(rejected, {
    ok: false,
    reason: "api-rejected",
    code: "FA_INVALID_SESSION",
    status: 200,
    errorMessage: null,
  });

  const failed = await pingSession(session, {
    base: "https://example.test/",
    fetchImpl: async () => { throw new Error("network down"); },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "request-error");
  assert.equal(failed.errorMessage, "network down");
});

test("pingSession reports invalid JSON responses", async () => {
  const result = await pingSession(session, {
    base: "https://example.test/",
    fetchImpl: async () => ({ status: 502, json: async () => { throw new Error("not json"); } }),
  });

  assert.deepEqual(result, {
    ok: false,
    reason: "invalid-response",
    code: null,
    status: 502,
    errorMessage: "not json",
  });
});

test("HTTP 401 confirms an authentication rejection without a Coremail error code", async () => {
  for (const response of [
    Response.json({ message: "Unauthorized" }, { status: 401 }),
    new Response("Unauthorized", { status: 401 }),
  ]) {
    const result = await pingSession(session, {
      base: "https://example.test/",
      fetchImpl: async () => response,
    });
    assert.deepEqual(result, {
      ok: false,
      reason: "api-rejected",
      code: null,
      status: 401,
      errorMessage: null,
    });
  }
});

test("pingSession does not treat server errors as authentication rejections", async () => {
  for (const [status, code] of [
    [503, "FA_INVALID_SESSION"],
    [429, "FA_INVALID_SESSION"],
    [200, "FA_SERVICE_UNAVAILABLE"],
    [403, "FA_PERMISSION_DENIED"],
  ]) {
    const result = await pingSession(session, {
      base: "https://example.test/",
      fetchImpl: async () => ({ status, json: async () => ({ code }) }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "request-error");
  }
});

test("mergeSetCookiesIntoHeader merges rolling updates and honors deletions", () => {
  const merged = mergeSetCookiesIntoHeader(
    "Coremail.sid=OLD; Coremail=abc; drop_me=1",
    [
      "Coremail.sid=NEW; Path=/; HttpOnly; Secure",
      "Coremail=xyz; Path=/",
      "drop_me=gone; Max-Age=0; Path=/",
      "extra=val=with=eq; SameSite=Lax",
    ],
  );
  assert.equal(merged.changed, true);
  assert.equal(merged.sid, "NEW");
  assert.equal(merged.cookieString, "Coremail.sid=NEW; Coremail=xyz; extra=val=with=eq");

  const unchanged = mergeSetCookiesIntoHeader(
    "Coremail.sid=SAME; Coremail=abc",
    ["Coremail.sid=SAME; Path=/; HttpOnly"],
  );
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.sid, "SAME");
  assert.equal(unchanged.cookieString, "Coremail.sid=SAME; Coremail=abc");

  const expired = mergeSetCookiesIntoHeader(
    "Coremail.sid=S; old=1",
    ["old=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT"],
    { nowMs: Date.parse("2026-12-31T00:00:00.000Z") },
  );
  assert.equal(expired.changed, true);
  assert.equal(expired.cookieString, "Coremail.sid=S");
});

test("pingSession reports rolling Set-Cookie renewals via onCookiesUpdated without changing return shape", async () => {
  let updated = null;
  const headers = new Headers();
  headers.append("set-cookie", "Coremail.sid=ROTATED; Path=/; HttpOnly");
  headers.append("set-cookie", "Coremail=new-tok; Path=/");

  const result = await pingSession(session, {
    base: "https://example.test/",
    fetchImpl: async () => ({ status: 200, headers, json: async () => ({ code: "S_OK" }) }),
    onCookiesUpdated: (next) => { updated = next; },
  });

  assert.deepEqual(result, {
    ok: true,
    reason: "ok",
    code: "S_OK",
    status: 200,
    errorMessage: null,
  });
  assert.deepEqual(updated, {
    sid: "ROTATED",
    cookieString: "coremail_sid=sid-test; Coremail.sid=ROTATED; Coremail=new-tok",
  });
});
