import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import Fastify from "fastify";

import { agentsRoutes } from "../src/adapters/sidecar/routes/agents.js";
import { buildWebuiServer, startWebui } from "../src/adapters/sidecar/server.js";
import { createAgentRuntimeManager } from "../src/adapters/sidecar/services/agent-runtime/index.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { MOCK_ACP_AGENT_PATH, readMockAcpAudit } from "./helpers/mock-acp-agent.js";
import { writeMockAgentLauncher } from "./helpers/mock-agent-launcher.js";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate, { timeoutMs = 10_000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function raceWithTimeout(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

function createMockAgentBinary(ctx, name, { scenario = {}, auditFile = null } = {}) {
  const binDir = join(ctx.caseRoot, "mock-bins");
  mkdirSync(binDir, { recursive: true });
  const scenarioPath = join(binDir, `${name}.scenario.json`);
  const resolvedAudit = auditFile || join(binDir, `${name}.audit.jsonl`);
  writeFileSync(scenarioPath, JSON.stringify(scenario, null, 2), "utf8");

  const scriptPath = writeMockAgentLauncher(binDir, name, {
    scriptPath: MOCK_ACP_AGENT_PATH,
    extraArgs: ["--scenario-file", scenarioPath, "--audit-file", resolvedAudit],
  });

  return {
    binaryPath: scriptPath,
    scenarioPath,
    auditFile: resolvedAudit,
    updateScenario(nextScenario) {
      writeFileSync(scenarioPath, JSON.stringify(nextScenario, null, 2), "utf8");
    },
    readAudit() {
      return readMockAcpAudit(resolvedAudit);
    },
  };
}

function createDistDir(ctx) {
  const distDir = join(ctx.caseRoot, "webui-dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ok</body></html>", "utf8");
  return distDir;
}

function insertTestEmail(db, {
  id,
  subject = "Test Subject",
  threadId = null,
  triageState = null,
  classificationIntent = "info",
} = {}) {
  const now = new Date().toISOString();
  const messageId = `<msg-route-${id}@example.com>`;
  db.prepare(`
    INSERT INTO emails (
      id, message_id, subject, from_addr, to_addr, date, text_body, thread_id
    ) VALUES (?, ?, ?, 'alice@example.com', 'bob@example.com', ?, 'Body text', ?)
  `).run(id, messageId, subject, now, threadId);

  if (triageState) {
    db.prepare(`
      INSERT INTO email_triage (email_id, state, updated_at)
      VALUES (?, ?, ?)
    `).run(id, triageState, now);
  }
  if (classificationIntent) {
    db.prepare(`
      INSERT INTO classifications (email_id, level, intent, confidence, classified_by, rule_version)
      VALUES (?, 'P2', ?, 0.9, 'rule', 'v1')
    `).run(id, classificationIntent);
  }
}

function insertTestAttachment(db, { id, emailId, filename = "doc.txt", parsedPath = "doc.txt" }) {
  db.prepare(`
    INSERT INTO attachments (id, email_id, filename, mime_type, size, parsed_path)
    VALUES (?, ?, ?, 'text/plain', 128, ?)
  `).run(id, emailId, filename, parsedPath);
}

async function bootstrapBrowserSession(app, host = "127.0.0.1:12345", extraHeaders = {}) {
  const nonce = app.localSessionService.issueBootstrapNonce(host);
  const res = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: {
      host,
      origin: `http://${host}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "x-zymail-ui": "1",
      ...extraHeaders,
    },
    payload: { nonce },
  });
  assert.equal(res.statusCode, 200, `bootstrap failed: ${res.body}`);
  const setCookie = res.headers["set-cookie"];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(raw && raw.includes("zymail_local_session="), "expected zymail_local_session cookie");
  return raw.split(";")[0];
}

function assertPublicErrorEnvelope(body, expectedCode) {
  assert.equal(body.code, expectedCode, `expected code ${expectedCode}, got ${JSON.stringify(body)}`);
  assert.equal(typeof body.message, "string");
  assert.ok(body.message.length > 0);
  assert.equal(typeof body.request_id, "string");
  assert.match(body.request_id, /^req_/);
  assert.equal(typeof body.retryable, "boolean");
}

/**
 * Open a real HTTP SSE connection against a listening Fastify server,
 * collecting parsed SSE frames and raw comment lines (`: heartbeat`).
 */
function openSseClient({ port, path, headers = {} }) {
  const frames = [];
  const comments = [];
  let statusCode = null;
  let responseHeaders = null;
  let rawBody = "";
  let buffer = "";
  let req = null;
  let resRef = null;
  let closed = false;

  const connectedPromise = new Promise((resolveConn, rejectConn) => {
    req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method: "GET",
      headers,
    }, (res) => {
      resRef = res;
      statusCode = res.statusCode;
      responseHeaders = res.headers;
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        rawBody += chunk;
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!block) continue;
          const lines = block.split("\n");
          if (lines.every((l) => l.startsWith(":"))) {
            comments.push(...lines);
            continue;
          }
          let id = null;
          let event = null;
          const dataLines = [];
          for (const line of lines) {
            if (line.startsWith(":")) {
              comments.push(line);
            } else if (line.startsWith("id:")) {
              id = line.slice(3).trim();
            } else if (line.startsWith("event:")) {
              event = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (event !== null || dataLines.length > 0) {
            let data = dataLines.join("\n");
            try {
              data = JSON.parse(data);
            } catch {
              // Keep string payload if not JSON.
            }
            frames.push({ id, event, data });
          }
        }
      });
      res.on("end", () => {
        closed = true;
      });
      res.on("close", () => {
        closed = true;
      });
      resolveConn();
    });
    req.on("error", (err) => {
      if (!closed) rejectConn(err);
    });
    req.end();
  });

  return {
    connectedPromise,
    frames,
    comments,
    get statusCode() {
      return statusCode;
    },
    get headers() {
      return responseHeaders;
    },
    get rawBody() {
      return rawBody;
    },
    get closed() {
      return closed;
    },
    close() {
      closed = true;
      try { resRef?.destroy(); } catch {}
      try { req?.destroy(); } catch {}
    },
  };
}

describe("T06-A: Sidecar 11 Agent REST/SSE Routes + server.js 4 Hooks", () => {
  let ctx;
  const appsToClose = [];
  const sseClientsToClose = [];
  const dbsToClose = [];

  function trackApp(app) {
    appsToClose.push(app);
    return app;
  }

  function trackSse(client) {
    sseClientsToClose.push(client);
    return client;
  }

  function trackDb(db) {
    dbsToClose.push(db);
    return db;
  }

  beforeEach(() => {
    ctx = createIsolatedAgentTestContext();
  });

  afterEach(async () => {
    while (sseClientsToClose.length > 0) {
      const client = sseClientsToClose.pop();
      client.close();
    }
    while (appsToClose.length > 0) {
      const app = appsToClose.pop();
      await app.close();
    }
    while (dbsToClose.length > 0) {
      const db = dbsToClose.pop();
      try { db.close(); } catch {}
    }
    await ctx.cleanup();
  });

  // -------------------------------------------------------------------------
  // 1. Dual-mode Authentication & Origin/CSRF Security Matrix
  // -------------------------------------------------------------------------
  it("enforces browser-mode session auth on GET /api/agents and /stream in both strictHost=true and strictHost=false", async () => {
    const distDir = createDistDir(ctx);
    const host = "127.0.0.1:12345";

    for (const strictHost of [true, false]) {
      const app = trackApp(await buildWebuiServer({
        distDir,
        db: ctx.db,
        zymailHome: ctx.zymailHome,
        attachmentRoot: ctx.attachmentRoot,
        env: ctx.env,
        allowUpdateChecks: false,
        strictHost,
        localSessionHosts: [host],
      }));

      // Missing zymail_local_session -> 401 LOCAL_SESSION_REQUIRED on GET /api/agents
      const unauthList = await app.inject({
        method: "GET",
        url: "/api/agents",
        headers: { host },
      });
      assert.equal(unauthList.statusCode, 401);
      assertPublicErrorEnvelope(unauthList.json(), "LOCAL_SESSION_REQUIRED");

      // Missing zymail_local_session -> 401 LOCAL_SESSION_REQUIRED on GET /stream
      const unauthStream = await app.inject({
        method: "GET",
        url: "/api/agent-runs/ar_missing/stream",
        headers: { host },
      });
      assert.equal(unauthStream.statusCode, 401);
      assertPublicErrorEnvelope(unauthStream.json(), "LOCAL_SESSION_REQUIRED");

      // Bootstrap valid browser session
      const sessionCookie = await bootstrapBrowserSession(app, host);

      // Valid session -> 200 on GET /api/agents
      const okList = await app.inject({
        method: "GET",
        url: "/api/agents",
        headers: { host, cookie: sessionCookie },
      });
      assert.equal(okList.statusCode, 200);
      const listBody = okList.json();
      assert.equal(listBody.isDesktopShell, false);
      assert.equal(listBody.providers.length, 5);

      // Origin & CSRF checks -> 403 ORIGIN_FORBIDDEN
      const missingUiHeader = await app.inject({
        method: "PATCH",
        url: "/api/agents/default",
        headers: {
          host,
          cookie: sessionCookie,
          "content-type": "application/json",
        },
        payload: { providerId: "workbuddy" },
      });
      assert.equal(missingUiHeader.statusCode, 403);
      assertPublicErrorEnvelope(missingUiHeader.json(), "ORIGIN_FORBIDDEN");

      const crossSitePost = await app.inject({
        method: "POST",
        url: "/api/agents/workbuddy/disconnect",
        headers: {
          host,
          cookie: sessionCookie,
          "x-zymail-ui": "1",
          "sec-fetch-site": "cross-site",
        },
      });
      assert.equal(crossSitePost.statusCode, 403);
      assertPublicErrorEnvelope(crossSitePost.json(), "ORIGIN_FORBIDDEN");

      const crossSiteGet = await app.inject({
        method: "GET",
        url: "/api/agents",
        headers: {
          host,
          cookie: sessionCookie,
          "sec-fetch-site": "cross-site",
        },
      });
      assert.equal(crossSiteGet.statusCode, 403);
      assertPublicErrorEnvelope(crossSiteGet.json(), "ORIGIN_FORBIDDEN");

      // R2-N01: Sec-Fetch-Site: same-site is rejected (403) while same-origin and none are allowed
      const sameSiteGet = await app.inject({
        method: "GET",
        url: "/api/agents",
        headers: {
          host,
          cookie: sessionCookie,
          "sec-fetch-site": "same-site",
        },
      });
      assert.equal(sameSiteGet.statusCode, 403);
      assertPublicErrorEnvelope(sameSiteGet.json(), "ORIGIN_FORBIDDEN");

      for (const allowedFetchSite of ["same-origin", "none"]) {
        const allowedGet = await app.inject({
          method: "GET",
          url: "/api/agents",
          headers: {
            host,
            cookie: sessionCookie,
            "sec-fetch-site": allowedFetchSite,
          },
        });
        assert.equal(allowedGet.statusCode, 200, `expected 200 for Sec-Fetch-Site: ${allowedFetchSite}`);
      }

      const badOrigin = await app.inject({
        method: "GET",
        url: "/api/agents",
        headers: {
          host,
          cookie: sessionCookie,
          origin: "http://evil.example",
        },
      });
      assert.equal(badOrigin.statusCode, 403);
      assertPublicErrorEnvelope(badOrigin.json(), "ORIGIN_FORBIDDEN");
    }
  });

  it("enforces desktop-mode localApiToken (403 INVALID_LOCAL_TOKEN) and accepts x-coremail-local-token", async () => {
    const distDir = createDistDir(ctx);
    const host = "127.0.0.1:12345";
    const localApiToken = "desktop-secret-token-xyz-123456";

    const app = trackApp(await buildWebuiServer({
      distDir,
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      allowUpdateChecks: false,
      strictHost: true,
      localSessionHosts: [host],
      localApiToken,
    }));

    // Missing local token -> 403 INVALID_LOCAL_TOKEN
    const noToken = await app.inject({
      method: "GET",
      url: "/api/agents",
      headers: { host },
    });
    assert.equal(noToken.statusCode, 403);
    assertPublicErrorEnvelope(noToken.json(), "INVALID_LOCAL_TOKEN");

    // Wrong local token -> 403 INVALID_LOCAL_TOKEN
    const badToken = await app.inject({
      method: "GET",
      url: "/api/agents",
      headers: { host, "x-coremail-local-token": "wrong-token" },
    });
    assert.equal(badToken.statusCode, 403);
    assertPublicErrorEnvelope(badToken.json(), "INVALID_LOCAL_TOKEN");

    // Valid x-coremail-local-token -> 200 (exempt from session cookie)
    const okDesktop = await app.inject({
      method: "GET",
      url: "/api/agents",
      headers: { host, "x-coremail-local-token": localApiToken },
    });
    assert.equal(okDesktop.statusCode, 200);
    assert.equal(okDesktop.json().isDesktopShell, true);

    // Desktop POST with x-coremail-local-token on loopback is allowed without browser-only x-zymail-ui: 1
    const okDisconnectNoUiHeader = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/disconnect",
      headers: { host, "x-coremail-local-token": localApiToken },
    });
    assert.equal(okDisconnectNoUiHeader.statusCode, 200);
    assert.deepEqual(okDisconnectNoUiHeader.json(), { ok: true, defaultProviderId: null });

    // Desktop POST with x-coremail-local-token + x-zymail-ui: 1 -> 200
    const okDisconnect = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/disconnect",
      headers: {
        host,
        "x-coremail-local-token": localApiToken,
        "x-zymail-ui": "1",
      },
    });
    assert.equal(okDisconnect.statusCode, 200);
    assert.deepEqual(okDisconnect.json(), { ok: true, defaultProviderId: null });

    // Desktop cookie via /__zymail/desktop-bootstrap WITHOUT session cookie -> 401 LOCAL_SESSION_REQUIRED
    const bootRes = await app.inject({
      method: "GET",
      url: `/__zymail/desktop-bootstrap?token=${encodeURIComponent(localApiToken)}`,
      headers: { host },
    });
    assert.equal(bootRes.statusCode, 303);
    const desktopCookie = (Array.isArray(bootRes.headers["set-cookie"])
      ? bootRes.headers["set-cookie"][0]
      : bootRes.headers["set-cookie"]).split(";")[0];

    const cookieOnly = await app.inject({
      method: "GET",
      url: "/api/agents",
      headers: { host, cookie: desktopCookie },
    });
    assert.equal(cookieOnly.statusCode, 401);
    assertPublicErrorEnvelope(cookieOnly.json(), "LOCAL_SESSION_REQUIRED");

    // Desktop cookie + browser session cookie -> 200 on GET, still requires x-zymail-ui: 1 on POST
    const sessionCookie = await bootstrapBrowserSession(app, host, { cookie: desktopCookie });
    const bothCookies = await app.inject({
      method: "GET",
      url: "/api/agents",
      headers: { host, cookie: `${desktopCookie}; ${sessionCookie}` },
    });
    assert.equal(bothCookies.statusCode, 200);

    const cookiePostMissingUi = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/disconnect",
      headers: { host, cookie: `${desktopCookie}; ${sessionCookie}` },
    });
    assert.equal(cookiePostMissingUi.statusCode, 403);
    assertPublicErrorEnvelope(cookiePostMissingUi.json(), "ORIGIN_FORBIDDEN");
  });

  // -------------------------------------------------------------------------
  // 2. Agents Endpoints (1-4): Strict Schema, Empty-Body Normalization, 3-State customBinaryPath
  // -------------------------------------------------------------------------
  it("supports all 4 /api/agents endpoints, strict additionalProperties:false, empty-body normalization, and 3-state customBinaryPath", async () => {
    const distDir = createDistDir(ctx);
    const host = "127.0.0.1:12345";
    const mockWb = createMockAgentBinary(ctx, "wb-acp");
    const mockOc = createMockAgentBinary(ctx, "oc-acp");

    const app = trackApp(await buildWebuiServer({
      distDir,
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      allowUpdateChecks: false,
      strictHost: true,
      localSessionHosts: [host],
    }));

    const sessionCookie = await bootstrapBrowserSession(app, host);
    const authHeaders = { host, cookie: sessionCookie, "x-zymail-ui": "1" };

    // GET /api/agents invalid query
    const badRefresh = await app.inject({
      method: "GET",
      url: "/api/agents?refresh=yes",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(badRefresh.statusCode, 400);
    assertPublicErrorEnvelope(badRefresh.json(), "INVALID_AGENT_REQUEST");

    const badExtraQuery = await app.inject({
      method: "GET",
      url: "/api/agents?refresh=1&foo=bar",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(badExtraQuery.statusCode, 400);
    assertPublicErrorEnvelope(badExtraQuery.json(), "INVALID_AGENT_REQUEST");

    // POST /connect rejects undeclared properties -> 400 INVALID_AGENT_REQUEST
    const connectExtra = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/connect",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { customBinaryPath: mockWb.binaryPath, extra: true },
    });
    assert.equal(connectExtra.statusCode, 400);
    assertPublicErrorEnvelope(connectExtra.json(), "INVALID_AGENT_REQUEST");

    // Connect workbuddy with explicit customBinaryPath
    const connWb = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/connect",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { customBinaryPath: mockWb.binaryPath, setAsDefault: true },
    });
    assert.equal(connWb.statusCode, 200, connWb.body);
    const connWbJson = connWb.json();
    assert.equal(connWbJson.provider.providerId, "workbuddy");
    assert.equal(connWbJson.provider.enabled, true);
    assert.equal(connWbJson.provider.isDefault, true);
    assert.equal(connWbJson.handshake.transport, "acp");
    assert.equal(connWbJson.handshake.protocolVersion, 1);

    // Re-connect workbuddy with empty body (no Content-Type) -> preserves customBinaryPath!
    const reConnWb = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/connect",
      headers: authHeaders,
    });
    assert.equal(reConnWb.statusCode, 200, reConnWb.body);
    assert.equal(reConnWb.json().provider.customBinaryPath, connWbJson.provider.customBinaryPath);
    assert.equal(reConnWb.json().provider.isDefault, true);

    // Connect opencode as second provider
    const connOc = await app.inject({
      method: "POST",
      url: "/api/agents/opencode/connect",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { customBinaryPath: mockOc.binaryPath, setAsDefault: false },
    });
    assert.equal(connOc.statusCode, 200, connOc.body);
    assert.equal(connOc.json().provider.isDefault, false);

    // PATCH /api/agents/default rejects extra fields -> 400 INVALID_AGENT_REQUEST
    const patchExtra = await app.inject({
      method: "PATCH",
      url: "/api/agents/default",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { providerId: "opencode", bogus: 1 },
    });
    assert.equal(patchExtra.statusCode, 400);
    assertPublicErrorEnvelope(patchExtra.json(), "INVALID_AGENT_REQUEST");

    // PATCH /api/agents/default disabled provider -> 409 PROVIDER_NOT_ENABLED
    const patchDisabled = await app.inject({
      method: "PATCH",
      url: "/api/agents/default",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { providerId: "codex" },
    });
    assert.equal(patchDisabled.statusCode, 409);
    assertPublicErrorEnvelope(patchDisabled.json(), "PROVIDER_NOT_ENABLED");

    // PATCH /api/agents/default unknown provider -> 404 AGENT_PROVIDER_NOT_FOUND
    const patchUnknown = await app.inject({
      method: "PATCH",
      url: "/api/agents/default",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { providerId: "nonexistent" },
    });
    assert.equal(patchUnknown.statusCode, 404);
    assertPublicErrorEnvelope(patchUnknown.json(), "AGENT_PROVIDER_NOT_FOUND");

    // PATCH /api/agents/default switch to opencode -> 200
    const patchOk = await app.inject({
      method: "PATCH",
      url: "/api/agents/default",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { providerId: "opencode" },
    });
    assert.equal(patchOk.statusCode, 200);
    assert.deepEqual(patchOk.json(), { ok: true, defaultProviderId: "opencode" });

    // POST /disconnect rejects extra field -> 400 INVALID_AGENT_REQUEST
    const discExtra = await app.inject({
      method: "POST",
      url: "/api/agents/opencode/disconnect",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { extra: 1 },
    });
    assert.equal(discExtra.statusCode, 400);
    assertPublicErrorEnvelope(discExtra.json(), "INVALID_AGENT_REQUEST");

    // POST /disconnect with empty body (no Content-Type) -> 200 and falls back default to workbuddy
    const discEmpty = await app.inject({
      method: "POST",
      url: "/api/agents/opencode/disconnect",
      headers: authHeaders,
    });
    assert.equal(discEmpty.statusCode, 200);
    assert.deepEqual(discEmpty.json(), { ok: true, defaultProviderId: "workbuddy" });

    // POST /disconnect with empty JSON body (Content-Type: application/json, payload "") -> 200
    const discEmptyJson = await app.inject({
      method: "POST",
      url: "/api/agents/opencode/disconnect",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: "",
    });
    assert.equal(discEmptyJson.statusCode, 200);
    assert.deepEqual(discEmptyJson.json(), { ok: true, defaultProviderId: "workbuddy" });

    // GET /api/agents?refresh=1 reflects updated state
    const finalList = await app.inject({
      method: "GET",
      url: "/api/agents?refresh=1",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(finalList.statusCode, 200);
    assert.equal(finalList.json().defaultProviderId, "workbuddy");
  });

  // -------------------------------------------------------------------------
  // 3. Runs CRUD, Idempotency, Cross-Endpoint Conflict, Filtering, Spam Recheck
  // -------------------------------------------------------------------------
  it("handles POST /api/agent-runs & /messages idempotency, cross-endpoint 409 conflict, list/detail queries, and continue-mode spam recheck", async () => {
    const distDir = createDistDir(ctx);
    const host = "127.0.0.1:12345";
    const mockWb = createMockAgentBinary(ctx, "wb-runs", {
      scenario: {
        turns: [
          { chunks: ["Turn 1 response"], stopReason: "end_turn" },
          { chunks: ["Turn 2 response"], stopReason: "end_turn" },
        ],
      },
    });

    insertTestEmail(ctx.db, { id: 101, subject: "Normal email", threadId: "th_alpha" });
    insertTestEmail(ctx.db, { id: 102, subject: "Standalone email", threadId: null });
    insertTestEmail(ctx.db, { id: 103, subject: "Spam email", triageState: "spam" });
    insertTestAttachment(ctx.db, { id: 501, emailId: 101, parsedPath: "att-501.txt" });

    const app = trackApp(await buildWebuiServer({
      distDir,
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      allowUpdateChecks: false,
      strictHost: true,
      localSessionHosts: [host],
    }));

    const sessionCookie = await bootstrapBrowserSession(app, host);
    const authHeaders = { host, cookie: sessionCookie, "x-zymail-ui": "1", "content-type": "application/json" };

    // Connect workbuddy
    const conn = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/connect",
      headers: authHeaders,
      payload: { customBinaryPath: mockWb.binaryPath, setAsDefault: true },
    });
    assert.equal(conn.statusCode, 200);

    // Extra field in root or meta -> 400 INVALID_AGENT_REQUEST
    const badRoot = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-bad-root",
        sourceKind: "email",
        prompt: "Summarize",
        meta: { emailId: 101 },
        undeclared: 123,
      },
    });
    assert.equal(badRoot.statusCode, 400);
    assertPublicErrorEnvelope(badRoot.json(), "INVALID_AGENT_REQUEST");

    const badMeta = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-bad-meta",
        sourceKind: "email",
        prompt: "Summarize",
        meta: { emailId: 101, extraKey: "nope" },
      },
    });
    assert.equal(badMeta.statusCode, 400);
    assertPublicErrorEnvelope(badMeta.json(), "INVALID_AGENT_REQUEST");

    // Spam email blocked on create -> 403 SPAM_BLOCKED
    const spamCreate = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-spam-1",
        sourceKind: "email",
        prompt: "Summarize spam",
        meta: { emailId: 103 },
      },
    });
    assert.equal(spamCreate.statusCode, 403);
    assertPublicErrorEnvelope(spamCreate.json(), "SPAM_BLOCKED");

    // First POST /api/agent-runs -> 201 deduplicated: false
    const createPayload = {
      clientRequestId: "cr-run-1",
      sourceKind: "email",
      prompt: "Summarize email 101",
      meta: { emailId: 101, title: "Summary 101" },
    };
    const r1 = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: createPayload,
    });
    assert.equal(r1.statusCode, 201, r1.body);
    const r1Json = r1.json();
    assert.equal(r1Json.deduplicated, false);
    assert.equal(r1Json.turn.turnIndex, 1);
    const runId = r1Json.run.runId;

    // Identical retry -> 200 deduplicated: true (same runId & turnId)
    const r1Dup = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: createPayload,
    });
    assert.equal(r1Dup.statusCode, 200, r1Dup.body);
    assert.equal(r1Dup.json().deduplicated, true);
    assert.equal(r1Dup.json().run.runId, runId);
    assert.equal(r1Dup.json().turn.turnId, r1Json.turn.turnId);

    // Same clientRequestId with different prompt -> 409 CLIENT_REQUEST_ID_CONFLICT
    const r1Conflict = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: { ...createPayload, prompt: "Different prompt" },
    });
    assert.equal(r1Conflict.statusCode, 409);
    assertPublicErrorEnvelope(r1Conflict.json(), "CLIENT_REQUEST_ID_CONFLICT");

    // Wait for turn 1 to complete
    await waitUntil(async () => {
      const detail = await app.inject({
        method: "GET",
        url: `/api/agent-runs/${runId}`,
        headers: { host, cookie: sessionCookie },
      });
      return detail.json().run.status === "completed";
    }, { label: "run 1 completion" });

    // Cross-endpoint reuse of cr-run-1 on POST /messages -> 409 CLIENT_REQUEST_ID_CONFLICT
    const crossConflict = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/messages`,
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-run-1",
        prompt: "Follow up",
      },
    });
    assert.equal(crossConflict.statusCode, 409);
    assertPublicErrorEnvelope(crossConflict.json(), "CLIENT_REQUEST_ID_CONFLICT");

    // Follow-up POST /messages -> 201 deduplicated: false
    const msgPayload = {
      clientRequestId: "cr-msg-2",
      prompt: "Give more details",
    };
    const m1 = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/messages`,
      headers: authHeaders,
      payload: msgPayload,
    });
    assert.equal(m1.statusCode, 201, m1.body);
    assert.equal(m1.json().deduplicated, false);
    assert.equal(m1.json().turn.turnIndex, 2);

    // Identical retry of POST /messages -> 200 deduplicated: true
    const m1Dup = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/messages`,
      headers: authHeaders,
      payload: msgPayload,
    });
    assert.equal(m1Dup.statusCode, 200, m1Dup.body);
    assert.equal(m1Dup.json().deduplicated, true);
    assert.equal(m1Dup.json().turn.turnId, m1.json().turn.turnId);

    // Wait for turn 2 to complete
    await waitUntil(async () => {
      const detail = await app.inject({
        method: "GET",
        url: `/api/agent-runs/${runId}`,
        headers: { host, cookie: sessionCookie },
      });
      const body = detail.json();
      return body.run.status === "completed" && body.run.latestTurnIndex === 2;
    }, { label: "turn 2 completion" });

    // Cross-endpoint reuse of cr-msg-2 on POST /api/agent-runs -> 409 CLIENT_REQUEST_ID_CONFLICT
    const reverseCross = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-msg-2",
        sourceKind: "email",
        prompt: "Give more details",
        meta: { emailId: 101 },
      },
    });
    assert.equal(reverseCross.statusCode, 409);
    assertPublicErrorEnvelope(reverseCross.json(), "CLIENT_REQUEST_ID_CONFLICT");

    // Mark email 101 as spam POST-turn-2 -> continue mode spam recheck returns 403 SPAM_BLOCKED!
    ctx.db.prepare(`
      INSERT INTO email_triage (email_id, state, updated_at)
      VALUES (101, 'spam', ?)
      ON CONFLICT(email_id) DO UPDATE SET state = 'spam', updated_at = excluded.updated_at
    `).run(new Date().toISOString());

    const m3Spam = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/messages`,
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-msg-3-spam",
        prompt: "Try continuing after spam",
      },
    });
    assert.equal(m3Spam.statusCode, 403);
    assertPublicErrorEnvelope(m3Spam.json(), "SPAM_BLOCKED");

    // Create a standalone thread run (thread_id IS NULL) to test GET /api/agent-runs filtering & pagination
    const rStandalone = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-run-standalone",
        sourceKind: "thread",
        prompt: "Analyze standalone thread",
        meta: { emailId: 102 },
      },
    });
    assert.equal(rStandalone.statusCode, 201);
    const standaloneRunId = rStandalone.json().run.runId;
    await waitUntil(async () => {
      const d = await app.inject({
        method: "GET",
        url: `/api/agent-runs/${standaloneRunId}`,
        headers: { host, cookie: sessionCookie },
      });
      return d.json().run.status === "completed";
    }, { label: "standalone run completion" });

    // GET /api/agent-runs with threadIdNull=1 isolates standalone thread run
    const listNullThread = await app.inject({
      method: "GET",
      url: "/api/agent-runs?sourceKind=thread&emailId=102&threadIdNull=1",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(listNullThread.statusCode, 200);
    assert.equal(listNullThread.json().items.length, 1);
    assert.equal(listNullThread.json().items[0].runId, standaloneRunId);

    // Conflicting threadId + threadIdNull=1 -> 400 INVALID_AGENT_REQUEST
    const listConflict = await app.inject({
      method: "GET",
      url: "/api/agent-runs?threadId=th_alpha&threadIdNull=1",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(listConflict.statusCode, 400);
    assertPublicErrorEnvelope(listConflict.json(), "INVALID_AGENT_REQUEST");

    // Unknown query param -> 400 INVALID_AGENT_REQUEST
    const listUnknown = await app.inject({
      method: "GET",
      url: "/api/agent-runs?bogus=1",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(listUnknown.statusCode, 400);
    assertPublicErrorEnvelope(listUnknown.json(), "INVALID_AGENT_REQUEST");

    // Cursor pagination with limit=1
    const page1 = await app.inject({
      method: "GET",
      url: "/api/agent-runs?limit=1",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(page1.statusCode, 200);
    assert.equal(page1.json().items.length, 1);
    assert.ok(page1.json().nextCursor);

    const page2 = await app.inject({
      method: "GET",
      url: `/api/agent-runs?limit=1&cursor=${encodeURIComponent(page1.json().nextCursor)}`,
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(page2.statusCode, 200);
    assert.equal(page2.json().items.length, 1);
    assert.notEqual(page2.json().items[0].runId, page1.json().items[0].runId);

    // GET /api/agent-runs/:runId with afterSeq & eventLimit
    const detailPaged = await app.inject({
      method: "GET",
      url: `/api/agent-runs/${runId}?afterSeq=0&eventLimit=2`,
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(detailPaged.statusCode, 200);
    const detailJson = detailPaged.json();
    assert.equal(detailJson.events.length, 2);
    assert.equal(detailJson.eventsHasMore, true);
    assert.equal(detailJson.events[0].seq, 1);
    assert.equal(detailJson.events[1].seq, 2);

    // GET /api/agent-runs/:runId invalid query -> 400
    const detailBadLimit = await app.inject({
      method: "GET",
      url: `/api/agent-runs/${runId}?eventLimit=501`,
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(detailBadLimit.statusCode, 400);
    assertPublicErrorEnvelope(detailBadLimit.json(), "INVALID_AGENT_REQUEST");

    // GET /api/agent-runs/ar_missing -> 404 AGENT_RUN_NOT_FOUND
    const detail404 = await app.inject({
      method: "GET",
      url: "/api/agent-runs/ar_missing",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(detail404.statusCode, 404);
    assertPublicErrorEnvelope(detail404.json(), "AGENT_RUN_NOT_FOUND");
  });

  // -------------------------------------------------------------------------
  // 4. Real HTTP SSE Stream (reply.hijack(), Headers, Snapshot, Deltas,
  //    Heartbeat, Last-Event-ID & ?afterSeq Reconnect, Validation, 404)
  // -------------------------------------------------------------------------
  it("streams real HTTP SSE with snapshot, text_delta, persisted id:<seq>, heartbeat, and Last-Event-ID/?afterSeq reconnect without drop or dup", async () => {
    const distDir = createDistDir(ctx);
    const mockWb = createMockAgentBinary(ctx, "wb-sse", {
      scenario: {
        turns: [
          {
            chunkDelayMs: 30,
            chunks: ["Hello ", "world ", "🚀!"],
            permissions: [
              {
                toolCallId: "tc_sse_1",
                title: "Prepare draft",
                kind: "execute",
                rawInput: { command: "zy-mail draft prepare 201" },
              },
            ],
            stopReason: "end_turn",
          },
        ],
      },
    });

    insertTestEmail(ctx.db, { id: 201, subject: "SSE email" });

    const app = trackApp(await buildWebuiServer({
      distDir,
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      allowUpdateChecks: false,
      strictHost: true,
      agentStreamHeartbeatMs: 150,
    }));

    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address();
    const host = `127.0.0.1:${port}`;
    app.localSessionService.setListeningHosts([host]);

    const sessionCookie = await bootstrapBrowserSession(app, host);
    const authHeaders = { host, cookie: sessionCookie, "x-zymail-ui": "1", "content-type": "application/json" };

    // Connect provider
    const connRes = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/connect",
      headers: authHeaders,
      payload: { customBinaryPath: mockWb.binaryPath, setAsDefault: true },
    });
    assert.equal(connRes.statusCode, 200);

    // Invalid Last-Event-ID -> 400 INVALID_AGENT_REQUEST (before hijack)
    for (const badId of ["-1", "abc", "", "1.5"]) {
      const badRes = await app.inject({
        method: "GET",
        url: "/api/agent-runs/ar_any/stream",
        headers: { host, cookie: sessionCookie, "last-event-id": badId },
      });
      assert.equal(badRes.statusCode, 400, `expected 400 for Last-Event-ID=${JSON.stringify(badId)}`);
      assertPublicErrorEnvelope(badRes.json(), "INVALID_AGENT_REQUEST");
    }

    // Missing runId -> 404 AGENT_RUN_NOT_FOUND JSON (before hijack)
    const missingStream = await app.inject({
      method: "GET",
      url: "/api/agent-runs/ar_does_not_exist/stream",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(missingStream.statusCode, 404);
    assertPublicErrorEnvelope(missingStream.json(), "AGENT_RUN_NOT_FOUND");

    // Start run
    const createRes = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-sse-1",
        sourceKind: "email",
        prompt: "Draft a reply",
        meta: { emailId: 201 },
      },
    });
    assert.equal(createRes.statusCode, 201);
    const runId = createRes.json().run.runId;

    // Connect SSE client #1 over real TCP loopback
    const sse1 = trackSse(openSseClient({
      port,
      path: `/api/agent-runs/${runId}/stream`,
      headers: { host, cookie: sessionCookie },
    }));
    await sse1.connectedPromise;

    assert.equal(sse1.statusCode, 200);
    assert.equal(sse1.headers["content-type"], "text/event-stream; charset=utf-8");
    assert.equal(sse1.headers["cache-control"], "no-cache, no-store, no-transform");
    assert.equal(sse1.headers["x-accel-buffering"], "no");

    // Wait for snapshot + permission_request + at least 1 heartbeat comment
    await waitUntil(
      () => sse1.frames.some((f) => f.event === "permission_request") && sse1.comments.includes(": heartbeat"),
      { label: "sse1 permission_request and heartbeat" },
    );

    // Verify snapshot frame has NO id, and persisted events have numeric id
    const snap1 = sse1.frames.find((f) => f.event === "snapshot");
    assert.ok(snap1, "expected initial snapshot frame");
    assert.equal(snap1.id, null);
    assert.equal(snap1.data.run.runId, runId);

    const permFrame = sse1.frames.find((f) => f.event === "permission_request");
    assert.ok(permFrame && permFrame.id, "permission_request must carry SSE id");
    const permSeq = Number(permFrame.id);
    const reqId = permFrame.data.reqId;

    // Disconnect client #1 right before permission_request (simulate drop at seq = permSeq - 1)
    sse1.close();

    // Resolve permission via HTTP (POST /permissions/:reqId) -> 200
    const permOk = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/permissions/${reqId}`,
      headers: authHeaders,
      payload: { decision: "allow_once" },
    });
    assert.equal(permOk.statusCode, 200, permOk.body);
    assert.equal(permOk.json().ok, true);

    // Second resolve on same reqId -> 409 PERMISSION_ALREADY_RESOLVED
    const permDup = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/permissions/${reqId}`,
      headers: authHeaders,
      payload: { decision: "allow_once" },
    });
    assert.equal(permDup.statusCode, 409);
    assertPublicErrorEnvelope(permDup.json(), "PERMISSION_ALREADY_RESOLVED");

    // Never-issued reqId -> 404 PERMISSION_REQUEST_NOT_FOUND
    const permMissing = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/permissions/perm_never_issued`,
      headers: authHeaders,
      payload: { decision: "deny" },
    });
    assert.equal(permMissing.statusCode, 404);
    assertPublicErrorEnvelope(permMissing.json(), "PERMISSION_REQUEST_NOT_FOUND");

    // Connect SSE client #2 with Last-Event-ID = permSeq - 1 (and conflicting lower ?afterSeq=0 to verify Last-Event-ID precedence)
    const sse2 = trackSse(openSseClient({
      port,
      path: `/api/agent-runs/${runId}/stream?afterSeq=0`,
      headers: { host, cookie: sessionCookie, "last-event-id": String(permSeq - 1) },
    }));
    await sse2.connectedPromise;

    await waitUntil(() => sse2.frames.some((f) => f.event === "run_completed"), {
      label: "sse2 run_completed",
    });

    // Verify zero dropped & zero duplicated discrete seqs starting from permSeq
    const sse2Persisted = sse2.frames.filter((f) => f.id !== null);
    const sse2Seqs = sse2Persisted.map((f) => Number(f.id));
    assert.ok(sse2Seqs.length >= 3, `expected >=3 events from seq ${permSeq}, got ${JSON.stringify(sse2Seqs)}`);
    assert.equal(sse2Seqs[0], permSeq, "Last-Event-ID must resume strictly after permSeq-1");
    for (let i = 1; i < sse2Seqs.length; i += 1) {
      assert.equal(sse2Seqs[i], sse2Seqs[i - 1] + 1, `seq gap or dup in ${JSON.stringify(sse2Seqs)}`);
    }

    // Verify text_delta frames have NO id (ephemeral hot stream)
    const textDeltas = sse2.frames.filter((f) => f.event === "text_delta");
    for (const d of textDeltas) {
      assert.equal(d.id, null);
    }

    // Reconnect client #3 using ?afterSeq=2 on completed run -> replays events > 2 cleanly
    const sse3 = trackSse(openSseClient({
      port,
      path: `/api/agent-runs/${runId}/stream?afterSeq=2`,
      headers: { host, cookie: sessionCookie },
    }));
    await sse3.connectedPromise;
    await waitUntil(() => sse3.frames.some((f) => f.event === "run_completed"), {
      label: "sse3 replay run_completed",
    });
    const sse3Seqs = sse3.frames.filter((f) => f.id !== null).map((f) => Number(f.id));
    assert.equal(sse3Seqs[0], 3);
    assert.equal(sse3Seqs.at(-1), sse2Seqs.at(-1));
    sse2.close();
    sse3.close();
  });

  // -------------------------------------------------------------------------
  // 5. POST /cancel Empty-Body Normalization & Default backgroundSync=false Teardown
  // -------------------------------------------------------------------------
  it("supports empty-body /cancel and unconditionally terminates child worker processes on app.close() with default backgroundSync=false", async () => {
    const distDir = createDistDir(ctx);
    const host = "127.0.0.1:12345";
    const mockWb = createMockAgentBinary(ctx, "wb-cancel", {
      scenario: {
        turns: [
          {
            // Hold open waiting for permission so cancel hits active turn + child process
            permissions: [
              {
                toolCallId: "tc_cancel_1",
                title: "Create draft",
                kind: "execute",
                rawInput: { command: "zy-mail draft prepare 301" },
              },
            ],
            chunks: ["Should not complete"],
            stopReason: "end_turn",
          },
        ],
      },
    });

    insertTestEmail(ctx.db, { id: 301, subject: "Cancel email" });

    // Explicitly rely on DEFAULT backgroundSync = false!
    const app = trackApp(await buildWebuiServer({
      distDir,
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      allowUpdateChecks: false,
      strictHost: true,
      localSessionHosts: [host],
    }));

    const sessionCookie = await bootstrapBrowserSession(app, host);
    const authHeaders = { host, cookie: sessionCookie, "x-zymail-ui": "1" };

    // Connect workbuddy
    const conn = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/connect",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { customBinaryPath: mockWb.binaryPath, setAsDefault: true },
    });
    assert.equal(conn.statusCode, 200);

    // Start run #1 (blocks on permission)
    const createRes = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: {
        clientRequestId: "cr-cancel-1",
        sourceKind: "email",
        prompt: "Wait on permission",
        meta: { emailId: 301 },
      },
    });
    assert.equal(createRes.statusCode, 201);
    const runId = createRes.json().run.runId;

    // Wait for waiting_permission
    await waitUntil(async () => {
      const d = await app.inject({
        method: "GET",
        url: `/api/agent-runs/${runId}`,
        headers: { host, cookie: sessionCookie },
      });
      return d.json().run.status === "waiting_permission";
    }, { label: "waiting_permission before cancel" });

    // Capture live worker child PID from mock-acp-agent audit log
    const auditEntries = mockWb.readAudit();
    const startupEntry = [...auditEntries].reverse().find((e) => e.type === "startup" && Number.isInteger(e.pid));
    assert.ok(startupEntry, "expected startup entry with child PID in mock audit log");
    const workerPid = startupEntry.pid;
    assert.equal(isPidAlive(workerPid), true, `worker PID ${workerPid} should be alive`);

    // POST /cancel with extra field -> 400 INVALID_AGENT_REQUEST
    const badCancel = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/cancel`,
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: { extra: 1 },
    });
    assert.equal(badCancel.statusCode, 400);
    assertPublicErrorEnvelope(badCancel.json(), "INVALID_AGENT_REQUEST");

    // POST /cancel with NO body & NO Content-Type -> 200 status: "cancelled"
    const okCancel = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/cancel`,
      headers: authHeaders,
    });
    assert.equal(okCancel.statusCode, 200, okCancel.body);
    assert.deepEqual(okCancel.json(), { ok: true, status: "cancelled" });

    // Re-cancel terminal run -> idempotent 200
    const dupCancel = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${runId}/cancel`,
      headers: { ...authHeaders, "content-type": "application/json" },
      payload: {},
    });
    assert.equal(dupCancel.statusCode, 200);
    assert.deepEqual(dupCancel.json(), { ok: true, status: "cancelled" });

    // Worker stays warm in pool until app.close(); now verify app.close() under default backgroundSync=false kills it!
    const closeIdx = appsToClose.indexOf(app);
    if (closeIdx !== -1) appsToClose.splice(closeIdx, 1);
    await app.close();

    await waitUntil(() => !isPidAlive(workerPid), {
      timeoutMs: 8000,
      label: `worker PID ${workerPid} termination after app.close()`,
    });
    assert.equal(isPidAlive(workerPid), false, "child worker process must be terminated on app.close()");
  });

  // -------------------------------------------------------------------------
  // 6. Compose Sessions source_email_id Filter, Concurrent continueRun Race & Read-Only DB Startup
  // -------------------------------------------------------------------------
  it("filters GET /api/compose-sessions?source_email_id=..., serializes concurrent continueRun, and tolerates writesBlockedBy read-only DB startup", async () => {
    const distDir = createDistDir(ctx);
    const host = "127.0.0.1:12345";
    const mockWb = createMockAgentBinary(ctx, "wb-conc", {
      scenario: {
        turns: [
          { chunks: ["Turn 1 ok"] },
          { chunks: ["Turn 2 ok"], delayBeforeEndMs: 500 },
        ],
      },
    });
    insertTestEmail(ctx.db, { id: 401, subject: "Compose filter email 401" });
    insertTestEmail(ctx.db, { id: 402, subject: "Compose filter email 402" });
    ctx.db.prepare("UPDATE emails SET api_mid = 'mid_401' WHERE id = 401").run();
    ctx.db.prepare("UPDATE emails SET api_mid = 'mid_402' WHERE id = 402").run();

    const app = trackApp(await buildWebuiServer({
      distDir,
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      agentTmpRoot: ctx.caseRoot,
      allowUpdateChecks: false,
      strictHost: true,
      localSessionHosts: [host],
    }));

    const sessionCookie = await bootstrapBrowserSession(app, host);
    const authHeaders = { host, cookie: sessionCookie, "x-zymail-ui": "1", "content-type": "application/json" };

    // A. GET /api/compose-sessions?source_email_id=... (matching, empty, invalid 400)
    const createCompose = await app.inject({
      method: "POST",
      url: "/api/compose-sessions",
      headers: authHeaders,
      payload: {
        request_id: "req_compose_401",
        mode: "reply",
        source_email_id: 401,
        to: ["alice@example.com"],
        subject: "Re: Compose filter email 401",
        html_body: "<p>Reply body</p>",
      },
    });
    assert.equal(createCompose.statusCode, 201, createCompose.body);
    const composeId = createCompose.json().compose_id;

    const matchRes = await app.inject({
      method: "GET",
      url: "/api/compose-sessions?source_email_id=401",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(matchRes.statusCode, 200, matchRes.body);
    const matchItems = matchRes.json().items ?? matchRes.json().sessions ?? [];
    assert.equal(matchItems.length, 1);
    assert.equal(matchItems[0].compose_id, composeId);

    const emptyRes = await app.inject({
      method: "GET",
      url: "/api/compose-sessions?source_email_id=402",
      headers: { host, cookie: sessionCookie },
    });
    assert.equal(emptyRes.statusCode, 200, emptyRes.body);
    const emptyItems = emptyRes.json().items ?? emptyRes.json().sessions ?? [];
    assert.equal(emptyItems.length, 0);

    for (const invalidVal of ["0", "-5", "abc", "1.5", ""]) {
      const badRes = await app.inject({
        method: "GET",
        url: `/api/compose-sessions?source_email_id=${encodeURIComponent(invalidVal)}`,
        headers: { host, cookie: sessionCookie },
      });
      assert.equal(badRes.statusCode, 400, `expected 400 for source_email_id=${JSON.stringify(invalidVal)}`);
    }

    // B. Concurrent continueRun idempotency (same clientRequestId) and busy rejection (different clientRequestId)
    const conn = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/connect",
      headers: authHeaders,
      payload: { customBinaryPath: mockWb.binaryPath, setAsDefault: true },
    });
    assert.equal(conn.statusCode, 200, conn.body);

    const r1 = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-conc-1",
        sourceKind: "email",
        prompt: "Turn 1",
        meta: { emailId: 401 },
      },
    });
    assert.equal(r1.statusCode, 201);
    const runId = r1.json().run.runId;
    await waitUntil(async () => {
      const d = await app.inject({
        method: "GET",
        url: `/api/agent-runs/${runId}`,
        headers: { host, cookie: sessionCookie },
      });
      return d.json().run.status === "completed";
    }, { label: "concurrent test turn 1 complete" });

    // Evict worker so continueRun performs async worker spawn + session/resume, widening race window
    await app.agentRuntimeManager.pool.evictWorker(runId);

    const [sameA, sameB, diffC] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/agent-runs/${runId}/messages`,
        headers: authHeaders,
        payload: { clientRequestId: "cr-conc-2-same", prompt: "Turn 2 same" },
      }),
      app.inject({
        method: "POST",
        url: `/api/agent-runs/${runId}/messages`,
        headers: authHeaders,
        payload: { clientRequestId: "cr-conc-2-same", prompt: "Turn 2 same" },
      }),
      app.inject({
        method: "POST",
        url: `/api/agent-runs/${runId}/messages`,
        headers: authHeaders,
        payload: { clientRequestId: "cr-conc-2-diff", prompt: "Turn 2 different" },
      }),
    ]);

    assert.deepEqual([sameA.statusCode, sameB.statusCode].sort(), [200, 201]);
    assert.equal(sameA.json().turn.turnId, sameB.json().turn.turnId);
    assert.equal(diffC.statusCode, 409);
    assertPublicErrorEnvelope(diffC.json(), "RUN_BUSY");

    await waitUntil(async () => {
      const d = await app.inject({
        method: "GET",
        url: `/api/agent-runs/${runId}`,
        headers: { host, cookie: sessionCookie },
      });
      return d.json().run.status === "completed";
    }, { label: "concurrent test turn 2 complete" });

    // C. Genuinely write-blocked DB (PRAGMA query_only = ON via writeBlockReason) starts cleanly
    //    without running mutating init(), serves reads, and rejects writes cleanly (R2-M21).
    let blockedReason = null;
    const roDb = trackDb(createDatabase(join(ctx.caseRoot, "ro-blocked.db"), {
      writeBlockReason: () => blockedReason,
    }));
    initSchema(roDb, { appVersion: "2.7.0-test" });
    const seedNow = new Date().toISOString();
    insertTestEmail(roDb, { id: 405, subject: "Read-only mail 405" });
    roDb.prepare(`
      INSERT INTO agent_connections (
        provider_id, enabled, is_default, preferred_transport, custom_binary_path, created_at, updated_at
      ) VALUES ('workbuddy', 1, 1, 'acp', ?, ?, ?)
    `).run(mockWb.binaryPath, seedNow, seedNow);
    roDb.prepare(`
      INSERT INTO agent_runs (
        run_id, client_request_id, request_fingerprint, provider_id, transport,
        session_cwd_key, source_kind, title, status, latest_turn_index, created_at, updated_at
      ) VALUES (
        'ar_ro_running_1', 'crq_ro_running_1', 'fp_ro_running_1', 'workbuddy', 'acp',
        'ro_running_1', 'email', 'Seeded running run', 'running', 1, ?, ?
      )
    `).run(seedNow, seedNow);

    // Activate the real SQLite write gate before constructing the server
    blockedReason = "thread-maintenance.lock";
    assert.equal(roDb.writesBlockedBy, "thread-maintenance.lock");
    assert.throws(
      () => roDb.prepare("UPDATE agent_runs SET status = 'failed' WHERE run_id = 'ar_ro_running_1'").run(),
      { code: "thread-maintenance.lock" },
    );

    const roApp = trackApp(await buildWebuiServer({
      distDir,
      db: roDb,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      agentTmpRoot: ctx.caseRoot,
      allowUpdateChecks: false,
      strictHost: false,
      localSessionHosts: [host],
    }));

    // Startup MUST NOT mutate or recover the seeded running row when writesBlockedBy is active
    const seededAfterBoot = roDb.prepare("SELECT status FROM agent_runs WHERE run_id = 'ar_ro_running_1'").get();
    assert.equal(seededAfterBoot?.status, "running");

    const roCookie = await bootstrapBrowserSession(roApp, host);
    const roReadHeaders = { host, cookie: roCookie };
    const roWriteHeaders = { host, cookie: roCookie, "x-zymail-ui": "1", "content-type": "application/json" };

    // Read-only resilience: GET /api/agent-runs & GET /api/agents succeed
    const roList = await roApp.inject({
      method: "GET",
      url: "/api/agent-runs",
      headers: roReadHeaders,
    });
    assert.equal(roList.statusCode, 200);
    assert.equal(roList.json().items.length, 1);
    assert.equal(roList.json().items[0].runId, "ar_ro_running_1");
    assert.equal(roList.json().items[0].status, "running");

    const roAgents = await roApp.inject({
      method: "GET",
      url: "/api/agents",
      headers: roReadHeaders,
    });
    assert.equal(roAgents.statusCode, 200);
    assert.equal(roAgents.json().defaultProviderId, "workbuddy");

    // Blocked writes return a clean error envelope and leave DB state unchanged
    const roBlockedDisconnect = await roApp.inject({
      method: "POST",
      url: "/api/agents/workbuddy/disconnect",
      headers: { host, cookie: roCookie, "x-zymail-ui": "1" },
    });
    assert.equal(roBlockedDisconnect.statusCode, 500);
    assertPublicErrorEnvelope(roBlockedDisconnect.json(), "AGENT_INTERNAL_ERROR");
    assert.equal(
      roDb.prepare("SELECT enabled FROM agent_connections WHERE provider_id = 'workbuddy'").get()?.enabled,
      1,
    );

    const roBlockedCreate = await roApp.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: roWriteHeaders,
      payload: {
        clientRequestId: "cr-ro-blocked-1",
        sourceKind: "email",
        prompt: "Should fail on read-only DB",
        meta: { emailId: 405 },
      },
    });
    assert.equal(roBlockedCreate.statusCode, 500);
    assertPublicErrorEnvelope(roBlockedCreate.json(), "AGENT_INTERNAL_ERROR");
    assert.equal(roDb.prepare("SELECT COUNT(*) AS n FROM agent_runs").get().n, 1);
  });

  // -------------------------------------------------------------------------
  // 7. R2-M15: SSE Stream Pre-Hijack Error Handling When Backlog Fetch Throws
  // -------------------------------------------------------------------------
  it("returns a clean HTTP 500 JSON error pre-hijack without hanging or leaking heartbeats when getEventsAfter throws (R2-M15)", async () => {
    const distDir = createDistDir(ctx);
    const mockWb = createMockAgentBinary(ctx, "wb-sse-err", {
      scenario: {
        turns: [{ chunks: ["Stream error recovery test"], stopReason: "end_turn" }],
      },
    });
    insertTestEmail(ctx.db, { id: 601, subject: "SSE error test mail" });

    const app = trackApp(await buildWebuiServer({
      distDir,
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      agentTmpRoot: ctx.caseRoot,
      allowUpdateChecks: false,
      strictHost: true,
      agentStreamHeartbeatMs: 100,
    }));

    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address();
    const host = `127.0.0.1:${port}`;
    app.localSessionService.setListeningHosts([host]);

    const sessionCookie = await bootstrapBrowserSession(app, host);
    const authHeaders = { host, cookie: sessionCookie, "x-zymail-ui": "1", "content-type": "application/json" };

    const connRes = await app.inject({
      method: "POST",
      url: "/api/agents/workbuddy/connect",
      headers: authHeaders,
      payload: { customBinaryPath: mockWb.binaryPath, setAsDefault: true },
    });
    assert.equal(connRes.statusCode, 200);

    const createRes = await app.inject({
      method: "POST",
      url: "/api/agent-runs",
      headers: authHeaders,
      payload: {
        clientRequestId: "cr-sse-err-1",
        sourceKind: "email",
        prompt: "Run before stream DB error",
        meta: { emailId: 601 },
      },
    });
    assert.equal(createRes.statusCode, 201);
    const runId = createRes.json().run.runId;

    await waitUntil(async () => {
      const d = await app.inject({
        method: "GET",
        url: `/api/agent-runs/${runId}`,
        headers: { host, cookie: sessionCookie },
      });
      return d.json().run.status === "completed";
    }, { label: "run completion before SSE getEventsAfter failure" });

    // Inject DB failure inside getEventsAfter (during snapshot/backlog fetch before hijack)
    const store = app.agentRuntimeManager.store;
    const origGetEventsAfter = store.getEventsAfter.bind(store);
    store.getEventsAfter = () => {
      throw new Error("SQLITE_IOERR simulated getEventsAfter failure");
    };

    try {
      // 1) Fastify inject receives clean 500 JSON error pre-hijack
      const injectRes = await app.inject({
        method: "GET",
        url: `/api/agent-runs/${runId}/stream`,
        headers: { host, cookie: sessionCookie },
      });
      assert.equal(injectRes.statusCode, 500);
      assert.match(String(injectRes.headers["content-type"] || ""), /application\/json/i);
      assertPublicErrorEnvelope(injectRes.json(), "AGENT_INTERNAL_ERROR");

      // 2) Real TCP HTTP client receives clean 500 JSON, closes cleanly, and receives zero heartbeats
      const tcpClient = trackSse(openSseClient({
        port,
        path: `/api/agent-runs/${runId}/stream`,
        headers: { host, cookie: sessionCookie },
      }));
      await tcpClient.connectedPromise;
      await waitUntil(() => tcpClient.closed, { label: "TCP stream error response close" });

      assert.equal(tcpClient.statusCode, 500);
      assert.match(String(tcpClient.headers["content-type"] || ""), /application\/json/i);
      assert.equal(tcpClient.comments.length, 0);
      assertPublicErrorEnvelope(JSON.parse(tcpClient.rawBody), "AGENT_INTERNAL_ERROR");

      // Wait briefly beyond heartbeat interval to confirm no leaked timer writes or throws
      await sleep(220);
      assert.equal(tcpClient.comments.length, 0);
    } finally {
      store.getEventsAfter = origGetEventsAfter;
    }

    // Restoring getEventsAfter lets a fresh SSE stream succeed cleanly
    const okClient = trackSse(openSseClient({
      port,
      path: `/api/agent-runs/${runId}/stream`,
      headers: { host, cookie: sessionCookie },
    }));
    await okClient.connectedPromise;
    await waitUntil(() => okClient.frames.some((f) => f.event === "run_completed"), {
      label: "recovered SSE stream run_completed",
    });
    assert.equal(okClient.statusCode, 200);
    okClient.close();
  });

  // -------------------------------------------------------------------------
  // 8. R2-M16: startWebui Aborts Cleanly on SIGTERM During Startup
  // -------------------------------------------------------------------------
  it("aborts startWebui cleanly when SIGTERM arrives while serverFactory is awaiting startup (R2-M16)", async () => {
    const distDir = createDistDir(ctx);
    const baselineSigterm = process.listenerCount("SIGTERM");
    const baselineSigint = process.listenerCount("SIGINT");
    const invokeAddedSigtermListener = (beforeSet) => {
      // Trigger only the listener registered by startWebui rather than process.emit("SIGTERM"),
      // which also fires node:test's own SIGTERM interruption handler on Node 22 CI runners.
      const added = process.listeners("SIGTERM").filter((fn) => !beforeSet.has(fn));
      assert.equal(added.length, 1, "startWebui should register exactly one SIGTERM listener");
      added[0]("SIGTERM");
    };

    // Case A: SIGTERM arrives while serverFactory is still awaiting
    const beforeListenersA = new Set(process.listeners("SIGTERM"));
    let listenCallsA = 0;
    let closeCallsA = 0;
    let createdAppA = null;
    const appA = await startWebui({
      port: 0,
      openBrowser: false,
      serverFactory: async () => {
        // Deliver SIGTERM while serverFactory is still pending
        invokeAddedSigtermListener(beforeListenersA);
        await sleep(20);
        const built = trackApp(await buildWebuiServer({
          distDir,
          db: ctx.db,
          zymailHome: ctx.zymailHome,
          attachmentRoot: ctx.attachmentRoot,
          env: ctx.env,
          agentTmpRoot: ctx.caseRoot,
          allowUpdateChecks: false,
          strictHost: true,
        }));
        createdAppA = built;
        const origListen = built.listen.bind(built);
        built.listen = async (...args) => {
          listenCallsA += 1;
          return origListen(...args);
        };
        const origClose = built.close.bind(built);
        built.close = async (...args) => {
          closeCallsA += 1;
          return origClose(...args);
        };
        return built;
      },
    });

    assert.equal(appA, createdAppA);
    assert.equal(listenCallsA, 0, "server must not start listening when SIGTERM arrived during serverFactory");
    assert.equal(closeCallsA, 1, "created server must be closed cleanly");
    assert.equal(appA.server.listening, false);
    assert.equal(process.listenerCount("SIGTERM"), baselineSigterm);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);

    // Case B: SIGTERM arrives while app.listen is in flight
    const beforeListenersB = new Set(process.listeners("SIGTERM"));
    let closeCallsB = 0;
    let closeFinishedB = false;
    let enableStrictHostCalls = 0;
    const appB = await startWebui({
      port: 0,
      openBrowser: false,
      serverFactory: async () => {
        const built = trackApp(await buildWebuiServer({
          distDir,
          db: ctx.db,
          zymailHome: ctx.zymailHome,
          attachmentRoot: ctx.attachmentRoot,
          env: ctx.env,
          agentTmpRoot: ctx.caseRoot,
          allowUpdateChecks: false,
          strictHost: true,
        }));
        if (built.localSessionService?.enableStrictHost) {
          const origEnableStrictHost = built.localSessionService.enableStrictHost.bind(built.localSessionService);
          built.localSessionService.enableStrictHost = (...args) => {
            enableStrictHostCalls += 1;
            return origEnableStrictHost(...args);
          };
        }
        const origListen = built.listen.bind(built);
        built.listen = async (...args) => {
          const res = await origListen(...args);
          invokeAddedSigtermListener(beforeListenersB);
          return res;
        };
        const origClose = built.close.bind(built);
        built.close = async (...args) => {
          closeCallsB += 1;
          await sleep(25);
          const res = await origClose(...args);
          closeFinishedB = true;
          return res;
        };
        return built;
      },
    });

    assert.equal(closeCallsB, 1, "listening server must be closed exactly once when SIGTERM arrives during listen");
    assert.equal(closeFinishedB, true, "startWebui must await server.close() completion when SIGTERM arrives during listen");
    assert.equal(enableStrictHostCalls, 0, "enableStrictHost must not run when SIGTERM aborted startup");
    assert.equal(appB.server.listening, false);
    assert.equal(process.listenerCount("SIGTERM"), baselineSigterm);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);

    // Case C: serverFactory rejects — both SIGTERM and SIGINT listeners must return to baseline
    const boom = new Error("simulated serverFactory failure");
    await assert.rejects(
      () => startWebui({
        port: 0,
        openBrowser: false,
        serverFactory: async () => {
          throw boom;
        },
      }),
      (err) => err === boom,
    );
    assert.equal(process.listenerCount("SIGTERM"), baselineSigterm);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);
  });

  it("closes active SSE streams promptly on app.close() with an injected agentRuntimeManager (R4-M15)", async () => {
    insertTestEmail(ctx.db, { id: 961, subject: "R4-M15 SSE close" });
    const distDir = createDistDir(ctx);
    const bin = createMockAgentBinary(ctx, "wb-r4-m15", {
      scenario: { chunks: ["Streaming..."], hang: true },
    });

    const externalMgr = createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      tmpRoot: ctx.caseRoot,
    });
    let closeCalls = 0;
    const origMgrClose = externalMgr.close.bind(externalMgr);
    externalMgr.close = async (...args) => {
      closeCalls += 1;
      return origMgrClose(...args);
    };

    let app = null;
    let req = null;
    try {
      await externalMgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: bin.binaryPath });
      const localApiToken = "tok_r4_m15_sse_test";
      app = await buildWebuiServer({
        distDir,
        db: ctx.db,
        zymailHome: ctx.zymailHome,
        attachmentRoot: ctx.attachmentRoot,
        env: ctx.env,
        localApiToken,
        agentRuntimeManager: externalMgr,
        allowUpdateChecks: false,
        strictHost: false,
      });
      await app.listen({ host: "127.0.0.1", port: 0 });
      const port = app.server.address().port;
      app.localSessionService.setListeningHosts([`127.0.0.1:${port}`]);

      const created = await externalMgr.createRun({
        clientRequestId: "req_r4_m15_sse",
        sourceKind: "email",
        prompt: "Open SSE then close app",
        meta: { emailId: 961 },
      });

      let sawSnapshot = false;
      let streamEnded = false;
      let statusCode = null;
      const streamClosedPromise = new Promise((resolveStream) => {
        req = http.get({
          host: "127.0.0.1",
          port,
          path: `/api/agent-runs/${created.run.runId}/stream`,
          headers: {
            host: `127.0.0.1:${port}`,
            "x-coremail-local-token": localApiToken,
          },
        }, (res) => {
          statusCode = res.statusCode;
          res.setEncoding("utf8");
          let buf = "";
          res.on("data", (chunk) => {
            buf += chunk;
            if (buf.includes("event: snapshot")) sawSnapshot = true;
          });
          res.once("end", () => {
            streamEnded = true;
            resolveStream();
          });
          res.once("close", () => {
            streamEnded = true;
            resolveStream();
          });
        });
        req.on("error", () => resolveStream());
      });

      await waitUntil(() => sawSnapshot, { label: `r4-m15 SSE snapshot received (status=${statusCode})` });

      const t0 = Date.now();
      await raceWithTimeout(
        app.close(),
        2500,
        "app.close() hung with active SSE stream",
      );
      app = null;
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 2000, `expected prompt app.close(), took ${elapsedMs}ms`);

      await raceWithTimeout(
        streamClosedPromise,
        1000,
        "SSE stream did not close on app.close()",
      );
      assert.equal(streamEnded, true);
      assert.equal(closeCalls, 0, "app.close() must not close an externally injected agentRuntimeManager");
    } finally {
      req?.destroy();
      if (app) {
        try { await app.close(); } catch {}
      }
      await origMgrClose({ graceMs: 150 });
    }
  });

  it("returns 403 INVALID_HOST for spoofed non-loopback Host on /api/agents when strictHost is false (R4-N03)", async () => {
    const distDir = createDistDir(ctx);
    const app = trackApp(await buildWebuiServer({
      distDir,
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      agentTmpRoot: ctx.caseRoot,
      allowUpdateChecks: false,
      strictHost: false,
    }));
    await app.listen({ host: "127.0.0.1", port: 0 });

    const res = await app.inject({
      method: "GET",
      url: "/api/agents",
      headers: {
        host: "evil.example.com:12345",
      },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().code, "INVALID_HOST");
  });

  it("returns 403 INVALID_HOST on direct agentsRoutes mount even when valid x-coremail-local-token is provided (R5-N02)", async () => {
    const localApiToken = "tok_r5_n02_direct_mount";
    const app = Fastify({ logger: false });
    await app.register(agentsRoutes, {
      agentRuntimeManager: {
        listProviders: () => ({ providers: [], defaultProviderId: null }),
      },
      localApiToken,
      sessionService: {
        validateHost(host) {
          return host === "127.0.0.1:12345"
            ? { ok: true }
            : { ok: false, code: "INVALID_HOST" };
        },
        authenticate() {
          return { ok: true };
        },
      },
    });
    await app.ready();

    try {
      const spoofed = await app.inject({
        method: "GET",
        url: "/api/agents",
        headers: {
          host: "evil.example.com:12345",
          "x-coremail-local-token": localApiToken,
        },
      });
      assert.equal(spoofed.statusCode, 403);
      assert.equal(spoofed.json().code, "INVALID_HOST");

      const allowed = await app.inject({
        method: "GET",
        url: "/api/agents",
        headers: {
          host: "127.0.0.1:12345",
          "x-coremail-local-token": localApiToken,
        },
      });
      assert.equal(allowed.statusCode, 200);
    } finally {
      await app.close();
    }
  });
});
