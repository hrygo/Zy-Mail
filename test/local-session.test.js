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

test("scopes proxied bootstrap cookies and validates the configured proxy token", () => {
  const host = "127.0.0.1:12345";
  const base = { host, origin: "http://127.0.0.1:12345", fetchSite: "same-origin", contentType: "application/json", clientKind: "local" };

  // A service configured with a proxy token rejects a wrong or missing token even
  // when the caller also presents a valid local API token.
  const proxied = createLocalSessionService({
    allowedHosts: [host],
    proxyToken: "proxy-secret",
    localApiToken: "local-secret",
  });
  for (const provided of [undefined, "wrong", "local-secret"]) {
    const nonce = proxied.issueBootstrapNonce(host);
    assert.throws(
      () => proxied.bootstrap({ ...base, nonce, proxyPrefix: "/api/dsh-mail/app", proxyToken: provided, localApiToken: "local-secret" }),
      /INVALID_PROXY_TOKEN/,
      String(provided),
    );
  }
  const ok = proxied.bootstrap({
    ...base,
    nonce: proxied.issueBootstrapNonce(host),
    proxyPrefix: "/api/dsh-mail/app",
    proxyToken: "proxy-secret",
  });
  assert.match(ok.set_cookie, /Path=\/api\/dsh-mail\/app/);

  // Any other proxy prefix is refused outright.
  assert.throws(
    () => proxied.bootstrap({ ...base, nonce: proxied.issueBootstrapNonce(host), proxyPrefix: "/api/other", proxyToken: "proxy-secret" }),
    /INVALID_PROXY_TOKEN/,
  );

  // A tokenless loopback service still accepts a proxied bootstrap when strict Host
  // and the one-time nonce are valid (dsh-work shared WebUI behind the host proxy).
  const tokenless = createLocalSessionService({ allowedHosts: [host] });
  const tokenlessCookies = tokenless.bootstrap({
    ...base,
    nonce: tokenless.issueBootstrapNonce(host),
    proxyPrefix: "/api/dsh-mail/app",
    proxyToken: "host-generated-token",
  });
  assert.match(tokenlessCookies.set_cookie, /Path=\/api\/dsh-mail\/app/);

  // A runtime-token service without a proxy token requires its own local API token.
  const localOnly = createLocalSessionService({ allowedHosts: [host], localApiToken: "local-secret" });
  assert.throws(
    () => localOnly.bootstrap({
      ...base,
      nonce: localOnly.issueBootstrapNonce(host),
      proxyPrefix: "/api/dsh-mail/app",
      proxyToken: "host-generated-token",
    }),
    /INVALID_PROXY_TOKEN/,
  );
  const localOk = localOnly.bootstrap({
    ...base,
    nonce: localOnly.issueBootstrapNonce(host),
    proxyPrefix: "/api/dsh-mail/app",
    proxyToken: "host-generated-token",
    localApiToken: "local-secret",
  });
  assert.match(localOk.set_cookie, /Path=\/api\/dsh-mail\/app/);
});
