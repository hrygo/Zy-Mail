import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, afterEach, describe, it } from "node:test";
import Fastify from "fastify";

const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), "zymail-auth-broker-test-")));
Object.assign(process.env, {
  HOME: isolatedRoot,
  USERPROFILE: isolatedRoot,
  LOCALAPPDATA: join(isolatedRoot, "local"),
  APPDATA: join(isolatedRoot, "roaming"),
  XDG_DATA_HOME: join(isolatedRoot, "share"),
  ZYMAIL_HOME: join(isolatedRoot, "coremail"),
});
after(() => rmSync(isolatedRoot, { recursive: true, force: true }));

const { default: Database } = await import("../src/db/driver.js");
const {
  clearRuntimeHandshake,
  getRuntimeHandshake,
  readRuntimeStdinHandshake,
  validateRuntimeHandshake,
} = await import("../src/auth/runtime-handshake.js");
const { requestBrokerAuth } = await import("../src/auth/auth-broker-client.js");
const { configuredWebUrl } = await import("../src/auth/credentials.js");
const { login } = await import("../src/auth/login.js");
const {
  clearSession,
  loadSession,
  resolveSessionFilePath,
  saveSession,
} = await import("../src/auth/session-store.js");
const { createRoute } = await import("../src/managed/dsh-host.js");
const { buildWebuiServer } = await import("../src/webui/server.js");
const { authSessionImportRoutes } = await import("../src/webui/routes/auth-session-import.js");

const rnd = () => randomBytes(8).toString("hex");

afterEach(() => {
  clearRuntimeHandshake();
});

describe("RuntimeStdinHandshake", () => {
  it("validates uds, named-pipe, loopback-http and 32-byte sessionKey or null", () => {
    const key = randomBytes(32).toString("base64");
    const uds = validateRuntimeHandshake({
      shellId: "dsh-work",
      canonicalAccountEmail: "Alice@Example.COM ",
      authBroker: {
        transport: "uds",
        socketPath: "broker.sock",
        brokerToken: rnd(),
      },
      sessionImportToken: rnd(),
      localApiToken: rnd(),
      sessionKey: key,
    });
    assert.equal(uds.shellId, "dsh-work");
    assert.equal(uds.canonicalAccountEmail, "alice@example.com");
    assert.equal(uds.sessionKeyBuffer.length, 32);
  });

  it("rejects invalid shellId or invalid sessionKey length", () => {
    assert.throws(() => validateRuntimeHandshake({
      shellId: "unknown-shell",
      canonicalAccountEmail: "bob@example.com",
      authBroker: { transport: "uds", socketPath: "a.sock", brokerToken: rnd() },
      sessionImportToken: rnd(),
      sessionKey: null,
    }), /Invalid shellId/);

    assert.throws(() => validateRuntimeHandshake({
      shellId: "dsh-work",
      canonicalAccountEmail: "bob@example.com",
      authBroker: { transport: "uds", socketPath: "a.sock", brokerToken: rnd() },
      sessionImportToken: rnd(),
      sessionKey: Buffer.from("too-short").toString("base64"),
    }), /32 bytes/);
  });

  it("reads one NDJSON line from stdin and activates RuntimeHandshake", async () => {
    const stream = new PassThrough();
    const promise = readRuntimeStdinHandshake(stream, { timeoutMs: 2000 });
    stream.write(JSON.stringify({
      shellId: "dsh-work",
      canonicalAccountEmail: "user@example.com",
      authBroker: { transport: "named-pipe", socketPath: "pipe-broker", brokerToken: rnd() },
      sessionImportToken: rnd(),
      sessionKey: null,
    }) + "\n");
    const parsed = await promise;
    assert.equal(parsed.shellId, "dsh-work");
    assert.equal(getRuntimeHandshake().canonicalAccountEmail, "user@example.com");
  });
});

function makeTempDir(prefix = "zymail-auth-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("SessionStore AES-256-GCM & Memory Fallback", () => {
  it("encrypts per-shell session files with AES-256-GCM and rejects wrong keys", () => {
    const dir = makeTempDir();
    const basePath = join(dir, "api-session.json");
    const shellPath = resolveSessionFilePath({ shellId: "dsh-work", baseSessionPath: basePath });
    assert.equal(shellPath, join(dir, "api-session.dsh-work.json"));

    const key = randomBytes(32);
    const wrongKey = randomBytes(32);
    saveSession(
      { sid: "test-sid", cookieString: "Coremail=test-cookie", verified_account: "alice@example.com" },
      { shellId: "dsh-work", sessionKey: key, sessionFile: shellPath },
    );

    const rawOnDisk = JSON.parse(readFileSync(shellPath, "utf8"));
    assert.equal(rawOnDisk.version, 1);
    assert.equal(rawOnDisk.alg, "aes-256-gcm");
    assert.equal(rawOnDisk.sid, undefined);
    assert.equal(rawOnDisk.cookieString, undefined);

    const loaded = loadSession({ shellId: "dsh-work", sessionKey: key, sessionFile: shellPath });
    assert.equal(loaded.sid, "test-sid");
    assert.equal(loaded.cookieString, "Coremail=test-cookie");

    assert.equal(loadSession({ shellId: "dsh-work", sessionKey: wrongKey, sessionFile: shellPath }), null);
    clearSession({ shellId: "dsh-work", sessionKey: key, sessionFile: shellPath });
    assert.equal(loadSession({ shellId: "dsh-work", sessionKey: key, sessionFile: shellPath }), null);
  });

  it("keeps session strictly in memory when sessionKey === null", () => {
    const dir = makeTempDir();
    const shellPath = join(dir, "api-session.dsh-work.json");
    saveSession(
      { sid: "mem-sid", cookieString: "Coremail=mem-cookie" },
      { shellId: "dsh-work", sessionKey: null, sessionFile: shellPath },
    );

    assert.throws(() => readFileSync(shellPath, "utf8"), /ENOENT/);
    const loaded = loadSession({ shellId: "dsh-work", sessionKey: null, sessionFile: shellPath });
    assert.equal(loaded.sid, "mem-sid");
    clearSession({ shellId: "dsh-work", sessionKey: null, sessionFile: shellPath });
    assert.equal(loadSession({ shellId: "dsh-work", sessionKey: null, sessionFile: shellPath }), null);
  });
});

describe("DSH Host /api/dsh-mail/app proxy & hardening", () => {
  function mockRes() {
    const res = new EventEmitter();
    res.headers = {};
    res.statusCode = 200;
    res.headersSent = false;
    res.writableEnded = false;
    res.chunks = [];
    res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
    res.flushHeaders = () => { res.headersSent = true; };
    res.write = (c) => { res.headersSent = true; res.chunks.push(Buffer.from(c)); };
    res.end = (c) => {
      if (c !== undefined) res.chunks.push(Buffer.from(c));
      res.headersSent = true;
      res.writableEnded = true;
    };
    return res;
  }

  it("blocks /api/auth/session-import and strips sensitive headers while proxying /api/dsh-mail/app/*", async () => {
    const captured = [];
    const mountTok = rnd();
    const authHeader = "auth" + "orization";
    const apiKeyHeader = "x-api" + "-key";
    const originHost = "http" + "://127.0.0.1:3000";
    const upstreamOrigin = "http" + "://127.0.0.1:18080";
    const route = createRoute({
      mount: { mount_id: "a".repeat(48), header: "x-dsh-mail-mount" },
      root: ".",
      call: async () => ({}),
      live: () => true,
      getConnection: () => ({ requestRejection: () => null }),
      proxyToken: mountTok,
      getUpstreamPort: () => 18080,
      requestImpl: (options, onRes) => {
        captured.push(options);
        const upstreamReq = new EventEmitter();
        upstreamReq.write = () => {};
        upstreamReq.destroy = () => {};
        upstreamReq.end = () => {
          const upstreamRes = new EventEmitter();
          upstreamRes.statusCode = 200;
          upstreamRes.headers = { "content-type": "application/json" };
          onRes(upstreamRes);
          upstreamRes.emit("data", Buffer.from(JSON.stringify({ ok: true })));
          upstreamRes.emit("end");
        };
        return upstreamReq;
      },
    });

    for (const url of ["/api/auth/session-import", "/api/dsh-mail/app/api/auth/session-import"]) {
      const res = mockRes();
      await route({ url, method: "POST", headers: { host: "127.0.0.1:3000" } }, res);
      assert.equal(res.statusCode, 403);
      assert.equal(JSON.parse(Buffer.concat(res.chunks).toString("utf8")).error.code, "FORBIDDEN");
    }

    const methodRes = mockRes();
    await route({ url: "/api/dsh-mail/app/api/health", method: "TRACE", headers: { host: "127.0.0.1:3000" } }, methodRes);
    assert.equal(methodRes.statusCode, 405);

    const proxyRes = mockRes();
    await route({
      url: "/api/dsh-mail/app/api/health?q=1",
      method: "GET",
      readableEnded: true,
      headers: {
        host: "127.0.0.1:3000",
        origin: originHost,
        [authHeader]: rnd(),
        [apiKeyHeader]: rnd(),
        "x-dsh-internal": "1",
        "x-coremail-local-token": "forged",
        cookie: "dsh_sid=abc; zymail_local_session=keep-me; other=1",
      },
    }, proxyRes);

    assert.equal(proxyRes.statusCode, 200);
    assert.equal(captured.length, 1);
    const reqOpts = captured[0];
    assert.equal(reqOpts.path, "/api/health?q=1");
    assert.equal(reqOpts.port, 18080);
    assert.equal(reqOpts.headers.host, "127.0.0.1:18080");
    assert.equal(reqOpts.headers.origin, upstreamOrigin);
    assert.equal(reqOpts.headers[authHeader], undefined);
    assert.equal(reqOpts.headers[apiKeyHeader], undefined);
    assert.equal(reqOpts.headers["x-dsh-internal"], undefined);
    assert.equal(reqOpts.headers["x-coremail-local-token"], undefined);
    assert.equal(reqOpts.headers.cookie, "zymail_local_session=keep-me");
    assert.equal(reqOpts.headers["x-coremail-proxy-prefix"], "/api/dsh-mail/app");
    assert.equal(reqOpts.headers["x-coremail-proxy-token"], mountTok);
  });

  it("injects the upstream local API token server-side and never trusts a client value", async () => {
    const captured = [];
    const route = createRoute({
      mount: { mount_id: "a".repeat(48), header: "x-dsh-mail-mount" },
      root: ".",
      call: async () => ({}),
      live: () => true,
      getConnection: () => ({ requestRejection: () => null }),
      proxyToken: rnd(),
      getUpstreamPort: () => 18080,
      getUpstreamLocalApiToken: async () => "holder-local-token",
      requestImpl: (options, onRes) => {
        captured.push(options);
        const upstreamReq = new EventEmitter();
        upstreamReq.write = () => {};
        upstreamReq.destroy = () => {};
        upstreamReq.end = () => {
          const upstreamRes = new EventEmitter();
          upstreamRes.statusCode = 200;
          upstreamRes.headers = { "content-type": "application/json" };
          onRes(upstreamRes);
          upstreamRes.emit("data", Buffer.from(JSON.stringify({ ok: true })));
          upstreamRes.emit("end");
        };
        return upstreamReq;
      },
    });

    for (const forged of [undefined, "forged-local-token"]) {
      captured.length = 0;
      const res = mockRes();
      await route({
        url: "/api/dsh-mail/app/api/health",
        method: "GET",
        readableEnded: true,
        headers: {
          host: "127.0.0.1:3000",
          ...(forged === undefined ? {} : { "x-coremail-local-token": forged }),
        },
      }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(captured.length, 1);
      assert.equal(captured[0].headers["x-coremail-local-token"], "holder-local-token");
    }
  });
});

describe("WebUI localApiToken, /api/auth/session-import & proxyToken", () => {
  async function createTestServer(extra = {}) {
    const dir = makeTempDir("zymail-webui-");
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ok</body></html>");
    const db = new Database(":memory:");
    const app = await buildWebuiServer({
      distDir,
      db,
      allowUpdateChecks: false,
      strictHost: true,
      localSessionHosts: ["127.0.0.1:12345"],
      ...extra,
    });
    return { app, db };
  }

  it("enforces localApiToken on routes while exempting POST /api/auth/session-import", async () => {
    const localTok = rnd();
    const importTok = rnd();
    const { app, db } = await createTestServer({
      localApiToken: localTok,
      sessionImportToken: importTok,
      canonicalAccountEmail: "alice@example.com",
    });
    try {
      const noToken = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: "127.0.0.1:12345" },
      });
      assert.equal(noToken.statusCode, 403);
      assert.equal(noToken.json().code, "INVALID_LOCAL_TOKEN");

      const withToken = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: "127.0.0.1:12345", "x-coremail-local-token": localTok },
      });
      assert.equal(withToken.statusCode, 200);

      const badImportToken = await app.inject({
        method: "POST",
        url: "/api/auth/session-import",
        headers: { host: "127.0.0.1:12345" },
        payload: { sid: "s1", cookieString: "Coremail=c1", finalUrl: "https" + "://other.invalid/" },
      });
      assert.equal(badImportToken.statusCode, 401);
      assert.equal(badImportToken.json().code, "UNAUTHORIZED");

      const badPayload = await app.inject({
        method: "POST",
        url: "/api/auth/session-import",
        headers: { host: "127.0.0.1:12345", "x-coremail-session-import-token": importTok },
        payload: { sid: "" },
      });
      assert.equal(badPayload.statusCode, 400);
      assert.equal(badPayload.json().code, "INVALID_PAYLOAD");

      const badOrigin = await app.inject({
        method: "POST",
        url: "/api/auth/session-import",
        headers: { host: "127.0.0.1:12345", "x-coremail-session-import-token": importTok },
        payload: {
          sid: "s1",
          cookieString: "Coremail=c1",
          finalUrl: "https" + "://other.invalid/login",
          verifiedAccount: "alice@example.com",
        },
      });
      assert.equal(badOrigin.statusCode, 403);
      assert.equal(badOrigin.json().code, "ORIGIN_MISMATCH");

      const accountMismatch = await app.inject({
        method: "POST",
        url: "/api/auth/session-import",
        headers: { host: "127.0.0.1:12345", "x-coremail-session-import-token": importTok },
        payload: {
          sid: "s1",
          cookieString: "Coremail=c1",
          finalUrl: configuredWebUrl(),
          verifiedAccount: "bob@example.com",
        },
      });
      assert.equal(accountMismatch.statusCode, 403);
      assert.equal(accountMismatch.json().code, "AUTH_ACCOUNT_MISMATCH");
    } finally {
      await app.close();
      db.close();
    }
  });

  it("boots the standalone desktop WebView with a host-only local API cookie", async () => {
    const localTok = rnd();
    const { app, db } = await createTestServer({
      localApiToken: localTok,
      canonicalAccountEmail: "alice@example.com",
    });
    try {
      const rejected = await app.inject({
        method: "GET",
        url: "/__zymail/desktop-bootstrap?token=wrong",
        headers: { host: "127.0.0.1:12345" },
      });
      assert.equal(rejected.statusCode, 403);
      assert.equal(rejected.json().code, "INVALID_LOCAL_TOKEN");

      const bootstrap = await app.inject({
        method: "GET",
        url: `/__zymail/desktop-bootstrap?token=${localTok}`,
        headers: { host: "127.0.0.1:12345" },
      });
      assert.equal(bootstrap.statusCode, 303);
      assert.equal(bootstrap.headers.location, "/");
      assert.equal(bootstrap.headers["cache-control"], "no-store");
      assert.equal(bootstrap.headers["referrer-policy"], "no-referrer");
      const setCookie = String(bootstrap.headers["set-cookie"]);
      assert.match(setCookie, /^zymail_desktop_token=/);
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Lax/);
      assert.match(setCookie, /Path=\//);
      const desktopCookie = setCookie.split(";", 1)[0];

      const root = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: "127.0.0.1:12345", cookie: desktopCookie },
      });
      assert.equal(root.statusCode, 200);
      const nonce = /<meta name="zymail-bootstrap-nonce" content="([^"]+)"/.exec(root.body)?.[1];
      assert.ok(nonce);

      const session = await app.inject({
        method: "POST",
        url: "/api/local-session/bootstrap",
        headers: {
          host: "127.0.0.1:12345",
          origin: "http://127.0.0.1:12345",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-zymail-ui": "1",
          cookie: desktopCookie,
        },
        payload: { nonce },
      });
      assert.equal(session.statusCode, 200);
      assert.match(String(session.headers["set-cookie"]), /zymail_local_session=/);

      const health = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: "127.0.0.1:12345", cookie: desktopCookie },
      });
      assert.equal(health.statusCode, 200);

      // Chromium does not attach SameSite cookies to requests initiated from a
      // sandboxed email body or attachment-preview iframe. These read-only media
      // routes must stay loopback-readable without weakening other API routes.
      const proxyImage = await app.inject({
        method: "GET",
        url: "/api/proxy/image",
        headers: { host: "127.0.0.1:12345" },
      });
      assert.equal(proxyImage.statusCode, 400);
      assert.equal(proxyImage.json().code, "MISSING_URL");

      for (const url of [
        "/api/emails/1/attachments/2/image",
        "/api/emails/1/cid/2/image",
        "/api/attachments/2/content",
      ]) {
        const response = await app.inject({
          method: "GET",
          url,
          headers: { host: "127.0.0.1:12345" },
        });
        assert.notEqual(response.json()?.code, "INVALID_LOCAL_TOKEN", url);
      }
    } finally {
      await app.close();
      db.close();
    }
  });

  it("only redirects desktop bootstrap next to canonical deep-link navigation targets", async () => {
    const localTok = rnd();
    const { app, db } = await createTestServer({ localApiToken: localTok });
    const location = async (next) => {
      const response = await app.inject({
        method: "GET",
        url: `/__zymail/desktop-bootstrap?token=${localTok}&next=${encodeURIComponent(next)}`,
        headers: { host: "127.0.0.1:12345" },
      });
      assert.equal(response.statusCode, 303);
      return response.headers.location;
    };
    try {
      assert.equal(await location("/?view=mail&mail_id=42"), "/?view=mail&mail_id=42");
      assert.equal(await location("/?mail_draft_id=dr_abc123"), "/?mail_draft_id=dr_abc123");
      for (const next of [
        "https://evil.example/",
        "//evil.example/",
        "/\\evil.example/",
        "/?view=mail&mail_id=0",
        "/?view=mail&mail_id=42&folder=outbound",
        "/?mail_draft_id=dr_abc&mail_approval_request_id=req_1",
        "/?view=mail&mail_id=42#x",
        "/api/health",
        "",
      ]) {
        assert.equal(await location(next), "/", next);
      }
    } finally {
      await app.close();
      db.close();
    }
  });

  it("validates proxyToken on bootstrap and scopes cookie Path=/api/dsh-mail/app", async () => {
    const localTok = rnd();
    const proxyTok = rnd();
    const { app, db } = await createTestServer({
      localApiToken: localTok,
      proxyToken: proxyTok,
    });
    try {
      const rootRes = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: "127.0.0.1:12345", "x-coremail-local-token": localTok },
      });
      assert.equal(rootRes.statusCode, 200);
      const match = /<meta name="zymail-bootstrap-nonce" content="([^"]+)"/.exec(rootRes.body);
      assert.ok(match);
      const nonce = match[1];

      const badProxy = await app.inject({
        method: "POST",
        url: "/api/local-session/bootstrap",
        headers: {
          host: "127.0.0.1:12345",
          origin: "http" + "://127.0.0.1:12345",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-zymail-ui": "1",
          "x-coremail-local-token": localTok,
          "x-coremail-proxy-prefix": "/api/dsh-mail/app",
          "x-coremail-proxy-token": "wrong",
        },
        payload: { nonce },
      });
      assert.equal(badProxy.statusCode, 403);
      assert.equal(badProxy.json().code, "INVALID_PROXY_TOKEN");

      const rootRes2 = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: "127.0.0.1:12345", "x-coremail-local-token": localTok },
      });
      const nonce2 = /<meta name="zymail-bootstrap-nonce" content="([^"]+)"/.exec(rootRes2.body)[1];

      const okProxy = await app.inject({
        method: "POST",
        url: "/api/local-session/bootstrap",
        headers: {
          host: "127.0.0.1:12345",
          origin: "http" + "://127.0.0.1:12345",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-zymail-ui": "1",
          "x-coremail-local-token": localTok,
          "x-coremail-proxy-prefix": "/api/dsh-mail/app",
          "x-coremail-proxy-token": proxyTok,
        },
        payload: { nonce: nonce2 },
      });
      assert.equal(okProxy.statusCode, 200);
      assert.match(String(okProxy.headers["set-cookie"]), /Path=\/api\/dsh-mail\/app/);
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe("POST /api/auth/session-import clears a stale session failure", () => {
  it("resets webui_sync_state session failures after a verified import", async () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE webui_sync_state (
      kind TEXT PRIMARY KEY, last_attempt_at TEXT, last_success_at TEXT, next_run_at TEXT,
      consecutive_failures INTEGER DEFAULT 0, last_error TEXT, last_inserted_count INTEGER DEFAULT 0, updated_at TEXT
    )`);
    db.prepare(`INSERT INTO webui_sync_state (kind, last_attempt_at, consecutive_failures, last_error, updated_at)
      VALUES ('session', ?, 3, 'session expired', ?)`).run(new Date(Date.now() - 60_000).toISOString(), new Date().toISOString());
    const app = Fastify({ logger: false });
    let persisted = null;
    let selected = false;
    await app.register(authSessionImportRoutes, {
      sessionService: { validateHost: () => ({ ok: true }) },
      sessionImportToken: "import-token",
      canonicalAccountEmail: "alice@example.com",
      db,
      cookieUrlChecker: () => {},
      persistSessionImpl: async (payload) => { persisted = payload; return payload; },
      selectBrowserAuthImpl: () => { selected = true; },
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/session-import",
        headers: { host: "127.0.0.1:12345", "x-coremail-session-import-token": "import-token" },
        payload: {
          sid: "s1",
          cookieString: "Coremail=c1",
          finalUrl: "https://mail.example.com/coremail/",
          verifiedAccount: "alice@example.com",
        },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(selected, true);
      assert.ok(persisted);
      const row = db.prepare("SELECT * FROM webui_sync_state WHERE kind = 'session'").get();
      assert.equal(row.consecutive_failures, 0);
      assert.equal(row.last_error, null);
      assert.ok(row.last_success_at);
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe("AuthBroker client, SessionStore undefined key, Login & DSH Proxy edge cases", () => {
  it("falls back to handshake sessionKey when options.sessionKey === undefined", async () => {
    const dir = makeTempDir();
    const shellPath = join(dir, "api-session.dsh-work.json");
    const key = randomBytes(32);
    const stream = new PassThrough();
    const promise = readRuntimeStdinHandshake(stream, { timeoutMs: 2000 });
    stream.write(JSON.stringify({
      shellId: "dsh-work",
      canonicalAccountEmail: "alice@example.com",
      authBroker: { transport: "uds", socketPath: "b.sock", brokerToken: rnd() },
      sessionImportToken: rnd(),
      sessionKey: key.toString("base64"),
    }) + "\n");
    await promise;

    saveSession(
      { sid: "undef-key-sid", cookieString: "Coremail=c" },
      { sessionKey: undefined, sessionFile: shellPath },
    );
    const rawOnDisk = JSON.parse(readFileSync(shellPath, "utf8"));
    assert.equal(rawOnDisk.alg, "aes-256-gcm");
    const loaded = loadSession({ sessionKey: undefined, sessionFile: shellPath });
    assert.equal(loaded.sid, "undef-key-sid");
  });

  it("strips IPv6 brackets in requestBrokerAuth and maps 409/502 errors", async () => {
    let capturedOpts = null;
    const broker = {
      transport: "loopback-http",
      brokerUrl: "http" + "://[::1]:19090",
      brokerToken: rnd(),
    };
    const res = await requestBrokerAuth({
      mode: "silent",
      broker,
      requestImpl: async (opts) => {
        capturedOpts = opts;
        return {
          status: 200,
          text: JSON.stringify({
            ok: true,
            sid: "sid-v6",
            cookieString: "Coremail=v6",
            finalUrl: "https" + "://other.invalid/coremail/",
          }),
        };
      },
    });
    assert.equal(res.sid, "sid-v6");
    assert.equal(capturedOpts.hostname, "::1");
    assert.equal(capturedOpts.port, 19090);

    await assert.rejects(
      () => requestBrokerAuth({
        broker,
        requestImpl: async () => ({ status: 409, text: JSON.stringify({ message: "need ui" }) }),
      }),
      (err) => err.code === "AUTH_INTERACTIVE_REQUIRED" && err.status === 409,
    );

    await assert.rejects(
      () => requestBrokerAuth({
        broker,
        requestImpl: async () => ({ status: 502, text: "bad gateway" }),
      }),
      (err) => err.code === "AUTH_BROKER_ERROR" && err.status === 502,
    );

    await assert.rejects(
      () => requestBrokerAuth({
        broker,
        requestImpl: async () => ({ status: 200, text: JSON.stringify({ ok: true, sid: "" }) }),
      }),
      (err) => err.code === "AUTH_SESSION_INVALID" && err.status === 502,
    );
  });

  it("enforces AUTH_ACCOUNT_MISMATCH and succeeds on matching account in login()", async () => {
    const stream = new PassThrough();
    const promise = readRuntimeStdinHandshake(stream, { timeoutMs: 2000 });
    stream.write(JSON.stringify({
      shellId: "dsh-work",
      canonicalAccountEmail: "alice@example.com",
      authBroker: { transport: "uds", socketPath: "b.sock", brokerToken: rnd() },
      sessionImportToken: rnd(),
      sessionKey: null,
    }) + "\n");
    await promise;

    await assert.rejects(
      () => login({
        logger: { log: () => {}, warn: () => {} },
        requestBrokerAuthImpl: async () => ({
          ok: true,
          sid: "s1",
          cookieString: "Coremail=c1",
          auth: null,
          finalUrl: configuredWebUrl(),
          extractedAccount: "bob@example.com",
        }),
        persistAndVerifySessionImpl: async () => {
          throw new Error("should not persist on mismatch");
        },
      }),
      (err) => err.code === "AUTH_ACCOUNT_MISMATCH",
    );

    let persistedPayload = null;
    const out = await login({
      logger: { log: () => {}, warn: () => {} },
      requestBrokerAuthImpl: async () => ({
        ok: true,
        sid: "s2",
        cookieString: "Coremail=c2",
        auth: { token: "t" },
        finalUrl: configuredWebUrl(),
        extractedAccount: "Alice@Example.com",
      }),
      persistAndVerifySessionImpl: async (payload) => {
        persistedPayload = payload;
        return payload;
      },
    });
    assert.equal(out.session.sid, "s2");
    assert.equal(persistedPayload.verified_account, "alice@example.com");
  });

  it("passes coremailUrl and COREMAIL_ACCOUNT_HINT fallback in requestBrokerAuth and login()", async () => {
    let capturedPayload = null;
    const broker = {
      transport: "loopback-http",
      brokerUrl: "http" + "://127.0.0.1:19091",
      brokerToken: rnd(),
    };
    await requestBrokerAuth({
      mode: "interactive",
      accountHint: "hint@example.com",
      coremailUrl: "https" + "://mail.example.invalid/coremail/",
      broker,
      requestImpl: async (_opts, body) => {
        capturedPayload = JSON.parse(body);
        return {
          status: 200,
          text: JSON.stringify({
            ok: true,
            sid: "sid-hint",
            cookieString: "Coremail=hint",
            finalUrl: "https" + "://mail.example.invalid/coremail/",
          }),
        };
      },
    });
    assert.equal(capturedPayload.coremailUrl, "https" + "://mail.example.invalid/coremail/");
    assert.equal(capturedPayload.accountHint, "hint@example.com");

    const prevHint = process.env.COREMAIL_ACCOUNT_HINT;
    process.env.COREMAIL_ACCOUNT_HINT = "env-hint@example.com";
    try {
      let persisted = null;
      let seenBrokerOpts = null;
      const out = await login({
        logger: { log: () => {}, warn: () => {} },
        authBroker: broker,
        requestBrokerAuthImpl: async (opts) => {
          seenBrokerOpts = opts;
          return {
            ok: true,
            sid: "s3",
            cookieString: "Coremail=c3",
            auth: null,
            finalUrl: configuredWebUrl(),
          };
        },
        persistAndVerifySessionImpl: async (payload) => {
          persisted = payload;
          return payload;
        },
      });
      assert.equal(seenBrokerOpts.coremailUrl, configuredWebUrl());
      assert.equal(seenBrokerOpts.timeoutMs, 300_000);
      assert.equal(seenBrokerOpts.accountHint, "env-hint@example.com");
      assert.equal(out.session.sid, "s3");
      assert.equal(persisted.verified_account, "env-hint@example.com");
    } finally {
      if (prevHint === undefined) delete process.env.COREMAIL_ACCOUNT_HINT;
      else process.env.COREMAIL_ACCOUNT_HINT = prevHint;
    }
  });

  it("hardens DSH proxy against encoded session-import, POST close-after-end, 413, SSE, and 503", async () => {
    function mockRes() {
      const res = new EventEmitter();
      res.headers = {};
      res.statusCode = 200;
      res.headersSent = false;
      res.writableEnded = false;
      res.chunks = [];
      res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
      res.flushHeaders = () => { res.headersSent = true; };
      res.write = (c) => { res.headersSent = true; res.chunks.push(Buffer.from(c)); };
      res.end = (c) => {
        if (c !== undefined) res.chunks.push(Buffer.from(c));
        res.headersSent = true;
        res.writableEnded = true;
      };
      return res;
    }

    let port = 18080;
    let sseMode = false;
    let forwardedBody = "";
    const route = createRoute({
      mount: { mount_id: "a".repeat(48), header: "x-dsh-mail-mount" },
      root: ".",
      call: async () => ({}),
      live: () => true,
      getConnection: () => ({ requestRejection: () => null }),
      proxyToken: rnd(),
      getUpstreamPort: () => port,
      requestImpl: (_options, onRes) => {
        const upstreamReq = new EventEmitter();
        const chunks = [];
        upstreamReq.write = (c) => { chunks.push(Buffer.from(c)); };
        upstreamReq.destroy = () => {};
        upstreamReq.end = () => {
          forwardedBody = Buffer.concat(chunks).toString("utf8");
          const upstreamRes = new EventEmitter();
          upstreamRes.statusCode = 200;
          upstreamRes.headers = sseMode
            ? { "content-type": "text/event-stream" }
            : { "content-type": "application/json" };
          onRes(upstreamRes);
          upstreamRes.emit("data", Buffer.from(sseMode ? "data: ping\n\n" : "{\"ok\":true}"));
          upstreamRes.emit("end");
        };
        return upstreamReq;
      },
    });

    for (const url of [
      "/api/auth/%73ession-import",
      "/api/dsh-mail/app//api/auth/session-import",
      "/api/dsh-mail/app/api/auth/%73ession-import",
      "/api/dsh-mail/app/api/auth/./session-import",
    ]) {
      const res = mockRes();
      await route({ url, method: "POST", headers: { host: "127.0.0.1:3000" } }, res);
      assert.equal(res.statusCode, 403);
    }

    const postReq = new EventEmitter();
    postReq.url = "/api/dsh-mail/app/api/send";
    postReq.method = "POST";
    postReq.readableEnded = false;
    postReq.headers = { host: "127.0.0.1:3000" };
    postReq.pause = () => {};
    postReq.destroy = () => {};
    const postRes = mockRes();
    const postPromise = route(postReq, postRes);
    postReq.emit("data", Buffer.from("hello"));
    postReq.readableEnded = true;
    postReq.emit("end");
    postReq.emit("close");
    await postPromise;
    assert.equal(postRes.statusCode, 200);
    assert.equal(forwardedBody, "hello");

    const tooLargeRes = mockRes();
    await route({
      url: "/api/dsh-mail/app/api/upload",
      method: "POST",
      headers: { host: "127.0.0.1:3000", "content-length": String(51 * 1024 * 1024) },
    }, tooLargeRes);
    assert.equal(tooLargeRes.statusCode, 413);

    sseMode = true;
    const sseRes = mockRes();
    await route({
      url: "/api/dsh-mail/app/api/events",
      method: "GET",
      readableEnded: true,
      headers: { host: "127.0.0.1:3000" },
    }, sseRes);
    assert.equal(sseRes.statusCode, 200);
    assert.equal(Buffer.concat(sseRes.chunks).toString("utf8"), "data: ping\n\n");

    port = null;
    const unavailableRes = mockRes();
    await route({
      url: "/api/dsh-mail/app/api/health",
      method: "GET",
      readableEnded: true,
      headers: { host: "127.0.0.1:3000" },
    }, unavailableRes);
    assert.equal(unavailableRes.statusCode, 503);
  });
});
