import assert from "node:assert/strict";
import test from "node:test";

import { createLocalClient } from "../src/workspace/local-client.js";

test("bootstraps on the same origin and keeps the cookie only in client memory", async () => {
  const calls = [];
  const responses = [
    new Response('<html><head><meta name="zymail-bootstrap-nonce" content="nonce_abcdefghijklmnopqrstuvwxyz0123456789"></head></html>', {
      headers: { "content-type": "text/html" },
    }),
    new Response(JSON.stringify({ authenticated: true, expires_at: "2026-08-31T00:00:00.000Z", request_id: "req_abcdefghijklmnopqrstuvwxyz" }), {
      headers: {
        "content-type": "application/json",
        "set-cookie": "zymail_local_session=session-value; HttpOnly; SameSite=Strict; Path=/",
      },
    }),
    new Response("ok", { status: 200 }),
  ];
  const client = createLocalClient({
    baseUrl: "http://127.0.0.1:12345",
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return responses.shift();
    },
  });

  const bootstrapped = await client.bootstrap();
  assert.equal(bootstrapped.authenticated, true);
  await client.request("/api/workspace/review");

  assert.equal(calls[0].url, "http://127.0.0.1:12345/");
  assert.equal(calls[1].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].options.body), { nonce: "nonce_abcdefghijklmnopqrstuvwxyz0123456789" });
  assert.equal(calls[1].options.headers.host, undefined);
  assert.equal(calls[2].options.headers.cookie, "zymail_local_session=session-value");
  assert.equal(client.cookie, undefined);
});

test("rejects cross-origin request targets before invoking fetch", async () => {
  let called = false;
  const client = createLocalClient({
    baseUrl: "http://127.0.0.1:12345",
    fetchImpl: async () => {
      called = true;
      return new Response("unexpected");
    },
  });

  await assert.rejects(() => client.request("http://evil.invalid/api/workspace/review"), /LOCAL_ORIGIN_REQUIRED/);
  assert.equal(called, false);
});
