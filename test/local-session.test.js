import assert from "node:assert/strict";
import test from "node:test";

import { createLocalSessionService } from "../src/workspace/local-session.js";

test("rejects localhost, trailing-dot, proxy, and wrong-port hosts", () => {
  const service = createLocalSessionService({
    allowedHosts: ["127.0.0.1:12345", "[::1]:12345"],
  });

  for (const host of [
    "localhost:12345",
    "127.0.0.1.:12345",
    "127.0.0.1:54321",
    "evil.invalid",
    "127.0.0.1:12345, evil.invalid",
    "127.0.0.1:12345\nX-Forwarded-Host: evil.invalid",
  ]) {
    assert.equal(service.validateHost(host).ok, false, host);
  }
  assert.equal(service.validateHost("127.0.0.1:12345").ok, true);
  assert.equal(service.validateHost("[::1]:12345").ok, true);
});

test("consumes a bootstrap nonce once and invalidates sessions after generation rotation", () => {
  let now = 1_700_000_000_000;
  const service = createLocalSessionService({
    allowedHosts: ["127.0.0.1:12345"],
    clock: () => now,
    randomBytes: () => Buffer.alloc(32, 7),
  });
  const nonce = service.issueBootstrapNonce("127.0.0.1:12345");
  const first = service.bootstrap({
    host: "127.0.0.1:12345",
    nonce,
    contentType: "application/json",
    clientKind: "local",
  });

  assert.equal(first.authenticated, true);
  assert.match(first.cookie, /^zymail_local_session=[A-Za-z0-9_-]+;/);
  assert.throws(
    () => service.bootstrap({ host: "127.0.0.1:12345", nonce, contentType: "application/json", clientKind: "local" }),
    /INVALID_BOOTSTRAP_NONCE/,
  );
  assert.equal(service.authenticate({ host: "127.0.0.1:12345", headers: { cookie: first.cookie } }).ok, true);

  service.rotateGeneration();
  assert.equal(service.authenticate({ host: "127.0.0.1:12345", headers: { cookie: first.cookie } }).ok, false);

  now += 12 * 60 * 60 * 1000 + 1;
  assert.equal(service.authenticate({ host: "127.0.0.1:12345", headers: { cookie: first.cookie } }).ok, false);
});

test("requires exact bootstrap input and emits a host-only strict cookie", () => {
  const service = createLocalSessionService({ allowedHosts: ["127.0.0.1:12345"], secure: true });
  const nonce = service.issueBootstrapNonce("127.0.0.1:12345");

  assert.throws(
    () => service.bootstrap({ host: "127.0.0.1:12345", nonce, contentType: "text/plain", clientKind: "local" }),
    /INVALID_BOOTSTRAP_REQUEST/,
  );
  const freshNonce = service.issueBootstrapNonce("127.0.0.1:12345");
  const result = service.bootstrap({
    host: "127.0.0.1:12345",
    origin: "https://127.0.0.1:12345",
    fetchSite: "same-origin",
    nonce: freshNonce,
    contentType: "application/json; charset=utf-8",
    clientKind: "local",
  });

  assert.match(result.set_cookie, /^zymail_local_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800; Secure$/);
  assert.doesNotMatch(result.set_cookie, /Domain=/i);
  assert.equal(result.request_id.startsWith("req_"), true);
  assert.equal("nonce" in result, false);
  assert.equal("session_id" in result, false);
});
