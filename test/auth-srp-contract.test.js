/**
 * P3-02 Auth SRP contracts: port implementations, application use cases and
 * the headless Playwright isolation boundary.
 *
 * Isolation: ZYMAIL_HOME points at a disposable mkdtemp directory before any
 * src/ module is imported; the directory is removed in after().
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";

const sandbox = mkdtempSync(join(tmpdir(), "zymail-auth-srp-test-"));
process.env.HOME = sandbox;
process.env.ZYMAIL_HOME = join(sandbox, ".zymail");
process.env.XDG_DATA_HOME = join(sandbox, "xdg");
after(() => rmSync(sandbox, { recursive: true, force: true }));

const root = resolve(import.meta.dirname, "..");

test("CoremailGateway implements CoremailGatewayPort and keeps legacy ApiSession identity", async () => {
  const [{ CoremailGateway }, { ApiSession }, { CoremailGatewayPort }] = await Promise.all([
    import("../src/infrastructure/coremail/coremail-gateway.js"),
    import("../src/auth/api-session.js"),
    import("../src/domain/ports/coremail-gateway-port.js"),
  ]);
  assert.equal(ApiSession, CoremailGateway, "legacy ApiSession name is an alias of CoremailGateway");
  assert.equal(CoremailGatewayPort.isSatisfiedBy(CoremailGateway.prototype), true);
  assert.equal(CoremailGatewayPort.isSatisfiedBy(ApiSession.prototype), true);
  for (const method of CoremailGatewayPort.methods) {
    assert.equal(typeof CoremailGateway.prototype[method], "function", method);
  }
});

test("DesktopIpcAuthBroker implements AuthBrokerPort, enforces account ownership and emits verified_account", async () => {
  const [{ AuthBrokerPort }, { DesktopIpcAuthBroker }] = await Promise.all([
    import("../src/domain/ports/auth-broker-port.js"),
    import("../src/infrastructure/desktop-ipc/auth-broker.js"),
  ]);
  const calls = [];
  const broker = new DesktopIpcAuthBroker({
    broker: { host: "127.0.0.1", port: 43123 },
    requestBrokerAuthImpl: async (args) => {
      calls.push(args);
      return {
        sid: "s".repeat(32),
        cookieString: "coremail_sid=" + "s".repeat(32),
        finalUrl: "https://mail.example.test/",
        extractedAccount: "Owner@Example.test",
        auth: null,
      };
    },
    getCanonicalAccountEmail: () => "owner@example.test",
    getConfiguredEmail: () => "owner@example.test",
    getCoremailUrl: () => "https://mail.example.test/",
  });
  assert.equal(AuthBrokerPort.isSatisfiedBy(broker), true);

  const result = await broker.requestBrokerAuth({ accountHint: "owner@example.test" });
  assert.equal(calls[0].mode, "interactive");
  assert.equal(calls[0].reason, "interactive_login");
  assert.equal(result.verified_account, "owner@example.test");

  await broker.refreshSession();
  assert.equal(calls[1].mode, "silent");
  assert.equal(calls[1].reason, "session_refresh");

  const mismatch = new DesktopIpcAuthBroker({
    broker: { host: "127.0.0.1", port: 43123 },
    requestBrokerAuthImpl: async () => ({
      sid: "s".repeat(32), cookieString: "x", finalUrl: "https://mail.example.test/", extractedAccount: "other@example.test",
    }),
    getCanonicalAccountEmail: () => "owner@example.test",
    getConfiguredEmail: () => "owner@example.test",
    getCoremailUrl: () => "https://mail.example.test/",
  });
  await assert.rejects(() => mismatch.refreshSession(), (error) => error?.code === "AUTH_ACCOUNT_MISMATCH");

  let stored = { sid: "s".repeat(32), cookieString: "c", verified_account: "owner@example.test" };
  const stateBroker = new DesktopIpcAuthBroker({ loadSession: async () => stored });
  assert.deepEqual(await stateBroker.describeAuthState(), {
    authenticated: true, account: "owner@example.test", source: "desktop-ipc",
  });
  stored = null;
  assert.deepEqual(await stateBroker.describeAuthState(), { authenticated: false, account: null, source: "none" });
});

test("domain auth rules redact credentials and compare accounts case-insensitively", async () => {
  const session = await import("../src/domain/auth/session.js");
  const redacted = session.redactSession({
    sid: "0123456789abcdef0123456789abcdef",
    cookieString: "coremail_sid=cookie-value-secret",
    auth: { token: "auth-token-secret" },
    verified_account: "owner@example.test",
  });
  const serialized = JSON.stringify(redacted);
  assert.equal(serialized.includes("cookie-value-secret"), false);
  assert.equal(serialized.includes("auth-token-secret"), false);
  assert.deepEqual(redacted, {
    hasSid: true, hasCookie: true, sidPrefix: "0123456789ab", hasAuth: true, verifiedAccount: "owner@example.test",
  });

  assert.equal(session.sessionAccountMatches("Owner@Example.test", "owner@example.test"), true);
  assert.equal(session.sessionAccountMatches("owner@example.test", "other@example.test"), false);
  assert.equal(session.sessionAccountMatches(undefined, "other@example.test"), true);

  assert.equal(session.resolveVerifiedAccount({
    canonicalAccountEmail: "Canonical@Example.test",
    extractedAccount: "extracted@example.test",
    configuredEmail: "configured@example.test",
    accountHint: "hint@example.test",
  }), "Canonical@Example.test");
  assert.equal(session.resolveVerifiedAccount({
    extractedAccount: "Extracted@Example.test",
    configuredEmail: "configured@example.test",
    accountHint: "hint@example.test",
  }), "Extracted@Example.test");
  assert.equal(session.resolveVerifiedAccount({ configuredEmail: "Configured@Example.test" }), "Configured@Example.test");
  assert.equal(session.resolveVerifiedAccount({ accountHint: "Hint@Example.test" }), "Hint@Example.test");
  assert.equal(session.resolveVerifiedAccount({}), undefined);

  assert.equal(session.isJsonAuthFailure({ code: "FA_SESSION_EXPIRED" }), true);
  assert.equal(session.isJsonAuthFailure({ code: "S_OK" }), false);
  assert.equal(session.isHttpAuthFailure({ status: 401 }), true);
  assert.equal(session.isHttpAuthFailure({ status: 500 }), false);
  assert.equal(session.isCoremailSessionRejection("FA_INVALID_SESSION"), true);
  assert.equal(session.isCoremailSessionRejection("work"), false);
});

test("application login use case prefers the desktop AuthBroker and falls back to Playwright only when absent", async () => {
  const { createLoginUseCase } = await import("../src/application/auth/interactive-login.js");
  const seen = {};
  const deps = {
    assertProductProfileAvailable: () => {},
    getRuntimeHandshake: () => null,
    discoverDesktopAttach: async () => null,
    requestBrokerAuth: async (options) => {
      seen.brokerRequest = options;
      return { sid: "s".repeat(32), cookieString: "c", finalUrl: "https://mail.example.test/", extractedAccount: "owner@example.test" };
    },
    persistAndVerifySession: async (session, options) => {
      seen.persisted = session;
      seen.persistOptions = options;
      return { ...session, verified: true };
    },
    coremailBrowserCookieUrl: (url) => url,
    configuredEmail: () => "owner@example.test",
    configuredWebUrl: () => "https://mail.example.test/",
    selectBrowserAuth: () => { seen.selected = true; },
    usesBrowserAuth: () => false,
    assertPlaywrightAllowed: () => { seen.playwrightAllowed = true; },
    loginSuccessLines: () => ["a", "b", "c", "d", "e"],
    loginCloseLines: () => ["x", "y", "z"],
    createLoginSignalController: () => ({ attachContext() {}, interrupted: false, async handleSignal() {} }),
    releaseLock: () => {},
    provisionEmbeddedPolicyIfNeeded: async () => {},
    loginWithPlaywright: async () => { seen.playwrightLogin = true; throw new Error("should not fall back"); },
  };
  const useCase = createLoginUseCase(deps);
  const result = await useCase.login({ authBroker: { host: "127.0.0.1", port: 1 }, logger: { log() {} } });
  assert.equal(seen.brokerRequest.mode, "interactive");
  assert.equal(seen.brokerRequest.reason, "interactive_login");
  assert.equal(seen.persisted.verified_account, "owner@example.test");
  assert.equal(seen.selected, true);
  assert.equal(seen.playwrightLogin, undefined);
  assert.equal(result.session.verified, true);

  const fallback = createLoginUseCase({ ...deps, loginWithPlaywright: async () => ({ fallback: true }) });
  const fallbackResult = await fallback.login({ logger: { log() {} } });
  assert.deepEqual(fallbackResult, { fallback: true });
  assert.equal(seen.playwrightAllowed, true);
});

test("application session refresh prefers silent AuthBroker and falls back to Playwright only when absent", async () => {
  const { createSessionRefreshUseCase } = await import("../src/application/auth/session-refresh.js");
  const seen = {};
  const useCase = createSessionRefreshUseCase({
    getRuntimeHandshake: () => null,
    discoverDesktopAttach: async () => null,
    requestBrokerAuth: async (options) => {
      seen.request = options;
      return { sid: "s".repeat(32), cookieString: "c", finalUrl: "https://mail.example.test/", extractedAccount: "owner@example.test" };
    },
    persistAndVerifySession: async (session) => { seen.persisted = session; return session; },
    coremailBrowserCookieUrl: (url) => url,
    configuredEmail: () => "owner@example.test",
    configuredWebUrl: () => "https://mail.example.test/",
    selectBrowserAuth: () => { seen.selected = true; },
    assertProductProfileAvailable: () => {},
    assertPlaywrightAllowed: () => { seen.playwrightAllowed = true; },
    refreshWithPlaywright: async () => ({ fallback: true }),
  });
  await useCase({ authBroker: { host: "127.0.0.1", port: 1 } });
  assert.equal(seen.request.mode, "silent");
  assert.equal(seen.persisted.verified_account, "owner@example.test");
  assert.equal(seen.selected, true);
  assert.equal(seen.playwrightAllowed, undefined);

  const fallback = await useCase({});
  assert.deepEqual(fallback, { fallback: true });
  assert.equal(seen.playwrightAllowed, true);
});

function listJsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listJsFiles(full));
    else if (entry.endsWith(".js")) out.push(full);
  }
  return out;
}

test("only the isolated headless-compat adapter may statically import Playwright; sidecar composition stays clean", () => {
  const files = listJsFiles(resolve(root, "src"));
  const staticImport = /^\s*import[\s\S]*?\bfrom\s+["']playwright-core["']/m;
  for (const file of files) {
    if (!staticImport.test(readFileSync(file, "utf8"))) continue;
    assert.match(file, /[\\/]src[\\/]infrastructure[\\/]headless-compat[\\/]/, "static playwright import outside adapter: " + file);
  }
  for (const [file, pattern] of [
    ["src/auth/browser-session.js", /^\s*import[^;]*from\s+["']playwright-core["']/m],
    ["src/auth/login.js", /^\s*import[^;]*from\s+["']playwright-core["']/m],
    ["src/application/auth/interactive-login.js", /playwright-core/],
    ["src/application/auth/session-refresh.js", /playwright-core/],
    ["src/composition/headless-container.js", /playwright/],
  ]) {
    assert.doesNotMatch(readFileSync(resolve(root, file), "utf8"), pattern, file);
  }
});
