import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const isolatedHome = mkdtempSync(join(tmpdir(), "zymail-sse-test-"));
process.env.ZYMAIL_HOME = isolatedHome;

const { createDatabase } = await import("../src/db/driver.js");
const { initSchema, bumpWebuiDataVersion } = await import("../src/db/index.js");
const { createActionItem } = await import("../src/services/action-item-service.js");
const { buildWebuiServer } = await import("../src/webui/server.js");

test.after(() => {
  rmSync(isolatedHome, { recursive: true, force: true });
});

async function startTestServer(t, { pollMs = 40, localApiToken } = {}) {
  const distDir = mkdtempSync(join(isolatedHome, "dist-"));
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(distDir, "index.html"), "<!doctype html><html><head><title>ZyMail</title></head><body></body></html>");
  const db = createDatabase(":memory:");
  initSchema(db);
  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, date, text_body, direction)
    VALUES (1, '<sse-1@test>', 'SENSITIVE_SSE_SUBJECT', 'secret-sender@example.test', '2026-11-23T08:00:00+08:00', 'SENSITIVE_SSE_BODY', 'inbound')
  `).run();

  const app = await buildWebuiServer({
    distDir,
    db,
    strictHost: true,
    backgroundSync: false,
    realtimePollMs: pollMs,
    realtimeHeartbeatMs: 60_000,
    ...(localApiToken ? { localApiToken } : {}),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const hostHeader = `127.0.0.1:${address.port}`;
  app.localSessionService.setListeningHosts([hostHeader]);
  app.localSessionService.enableStrictHost();

  t.after(async () => {
    await app.close();
    db.close();
  });

  return { app, db, baseUrl, hostHeader };
}

async function issueSessionCookie(app, hostHeader) {
  const page = await app.inject({ method: "GET", url: "/", headers: { host: hostHeader } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const res = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: {
      host: hostHeader,
      "content-type": "application/json",
      "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin",
    },
    payload: { nonce },
  });
  assert.equal(res.statusCode, 200);
  return res.headers["set-cookie"].split(";", 1)[0];
}

function openSseStream(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      resolve({ req, res });
    });
    req.on("error", reject);
  });
}

function waitForSseEvent(res, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for SSE event. Received:\n${buffer}`));
    }, timeoutMs);

    function onData(chunk) {
      buffer += chunk.toString("utf8");
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        if (!frame.trim() || frame.startsWith(":")) continue;
        let eventName = "message";
        let dataLine = "";
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
        }
        const event = { event: eventName, data: dataLine ? JSON.parse(dataLine) : null, raw: frame };
        if (predicate(event)) {
          cleanup();
          resolve(event);
          return;
        }
      }
    }

    function onError(err) {
      cleanup();
      reject(err);
    }

    function cleanup() {
      clearTimeout(timer);
      res.off("data", onData);
      res.off("error", onError);
    }

    res.on("data", onData);
    res.on("error", onError);
  });
}

test("GET /api/events requires LocalSession authentication and blocks cross-origin requests", async (t) => {
  const { app, baseUrl, hostHeader } = await startTestServer(t);

  const unauth = await fetch(`${baseUrl}/api/events`, { headers: { host: hostHeader } });
  assert.equal(unauth.status, 401);
  assert.equal((await unauth.json()).code, "LOCAL_SESSION_REQUIRED");

  const cookie = await issueSessionCookie(app, hostHeader);
  const evil = await fetch(`${baseUrl}/api/events`, {
    headers: { host: hostHeader, cookie, origin: "http://evil.example" },
  });
  assert.equal(evil.status, 403);
  assert.equal((await evil.json()).code, "FORBIDDEN");
});

test("GET /api/events accepts only the native shell local token without a browser session", async (t) => {
  const localApiToken = "n".repeat(64);
  const { baseUrl, hostHeader } = await startTestServer(t, { localApiToken });

  const wrong = await fetch(`${baseUrl}/api/events`, {
    headers: { host: hostHeader, "x-coremail-local-token": "w".repeat(64) },
  });
  assert.equal(wrong.status, 403);
  assert.equal((await wrong.json()).code, "INVALID_LOCAL_TOKEN");

  const { req, res } = await openSseStream(`${baseUrl}/api/events`, {
    host: hostHeader,
    "x-coremail-local-token": localApiToken,
    "x-zymail-ui": "1",
  });
  t.after(() => {
    try { req.destroy(); } catch {}
    try { res.destroy(); } catch {}
  });
  assert.equal(res.statusCode, 200);
  const snapshot = await waitForSseEvent(res, (evt) => evt.event === "desktop_snapshot");
  assert.equal(snapshot.data.type, "desktop_snapshot");
  assert.equal(typeof snapshot.data.unread_total, "number");
  assert.equal(JSON.stringify(snapshot).includes("SENSITIVE_SSE"), false);
});

test("GET /api/events streams ready, local mutations, and external SQLite updates without leaking mail fields", async (t) => {
  const { app, db, baseUrl, hostHeader } = await startTestServer(t);
  const cookie = await issueSessionCookie(app, hostHeader);

  const { req, res } = await openSseStream(`${baseUrl}/api/events`, {
    host: hostHeader,
    cookie,
    origin: `http://${hostHeader}`,
  });
  t.after(() => {
    try { req.destroy(); } catch {}
    try { res.destroy(); } catch {}
  });

  assert.equal(res.statusCode, 200);
  const ready = await waitForSseEvent(res, (evt) => evt.event === "ready");
  assert.equal(typeof ready.data.dataVersion, "number");

  // 1. In-process WebUI mutation triggers instant notification.
  const mutationPromise = waitForSseEvent(res, (evt) => evt.event === "change");
  const patchRes = await fetch(`${baseUrl}/api/emails/1/read`, {
    method: "PATCH",
    headers: {
      host: hostHeader,
      cookie,
      origin: `http://${hostHeader}`,
      "content-type": "application/json",
      "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ is_read: 1 }),
  });
  assert.equal(patchRes.status, 200);
  const changeEvt1 = await mutationPromise;
  assert.equal(changeEvt1.data.type, "data_version");
  assert.equal(patchRes.headers.get("x-zymail-data-version"), String(changeEvt1.data.dataVersion));
  assert.equal(patchRes.headers.get("x-zymail-data-version-before"), String(ready.data.dataVersion));
  assert.equal(JSON.stringify(changeEvt1).includes("SENSITIVE_SSE"), false);

  // 2. Read-only POST /api/knowledge/search and compose auto-save PATCH (even when returning 2xx)
  // must not broadcast SSE changes.
  const composeCreatePromise = waitForSseEvent(res, (evt) => evt.event === "change" && evt.data.type === "draft_changed");
  const createRes = await fetch(`${baseUrl}/api/compose-sessions`, {
    method: "POST",
    headers: {
      host: hostHeader,
      cookie,
      origin: `http://${hostHeader}`,
      "content-type": "application/json",
      "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({
      request_id: `req_${"a".repeat(26)}`,
      mode: "new",
      to: [],
      cc: [],
      bcc: [],
      subject: "",
      html_body: "",
    }),
  });
  if (createRes.status !== 201) {
    composeCreatePromise.catch(() => {});
  }
  assert.equal(createRes.status, 201);
  assert.equal(createRes.headers.get("x-zymail-data-version"), null);
  assert.equal(createRes.headers.get("x-zymail-data-version-before"), null);
  const createdBody = await createRes.json();
  const composeId = createdBody.compose_id || createdBody.session?.compose_id;
  assert.ok(composeId);
  await composeCreatePromise;

  let spuriousEvent = null;
  const unexpectedPromise = waitForSseEvent(res, (evt) => evt.event === "change", 150)
    .then((evt) => { spuriousEvent = evt; })
    .catch(() => {});

  const ksRes = await fetch(`${baseUrl}/api/knowledge/search`, {
    method: "POST",
    headers: {
      host: hostHeader,
      cookie,
      origin: `http://${hostHeader}`,
      "content-type": "application/json",
      "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ scope_id: "personal", purpose: "browse" }),
  });
  assert.equal(ksRes.status, 200);
  assert.equal(ksRes.headers.get("x-zymail-data-version"), null);

  const composePatchRes = await fetch(`${baseUrl}/api/compose-sessions/${composeId}`, {
    method: "PATCH",
    headers: {
      host: hostHeader,
      cookie,
      origin: `http://${hostHeader}`,
      "content-type": "application/json",
      "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({
      request_id: `req_${"b".repeat(26)}`,
      expected_version: 1,
      to: [],
      cc: [],
      bcc: [],
      subject: "autosave",
      html_body: "",
    }),
  });
  assert.equal(composePatchRes.status, 200);
  assert.equal(composePatchRes.headers.get("x-zymail-data-version"), null);

  await unexpectedPromise;
  assert.equal(spuriousEvent, null);

  // 3. External CLI/DB write detected by lazy probe while subscriber is active.
  const externalPromise = waitForSseEvent(res, (evt) => evt.event === "change" && evt.data.dataVersion > changeEvt1.data.dataVersion);
  bumpWebuiDataVersion(db);
  const changeEvt2 = await externalPromise;
  assert.ok(changeEvt2.data.dataVersion > changeEvt1.data.dataVersion);

  // 4. External CLI action-item write (via shared action-item-service) bumps dataVersion and emits change.
  const actionPromise = waitForSseEvent(res, (evt) => evt.event === "change" && evt.data.dataVersion > changeEvt2.data.dataVersion);
  createActionItem(db, {
    emailId: 1,
    description: "CLI created action item",
    deadline: "2026-11-25",
    priority: "high",
  });
  const changeEvt3 = await actionPromise;
  assert.equal(changeEvt3.data.type, "data_version");
  assert.ok(changeEvt3.data.dataVersion > changeEvt2.data.dataVersion);
});
