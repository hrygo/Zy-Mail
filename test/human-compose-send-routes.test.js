import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildWebuiServer } from "../src/webui/server.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createHumanComposeService } from "../src/services/human-compose-service.js";
import { newPublicId } from "../src/workspace/ids.js";

const HOST = "127.0.0.1:12345";
const ORIGIN = `http://${HOST}`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zy-compose-send-routes-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
  initSchema(db);
  const composeService = createHumanComposeService({ db, storageRoot: join(root, "compose") });
  const calls = [];
  const humanComposeSendService = {
    async send(input) {
      calls.push(["send", input]);
      return {
        schema_version: 1,
        compose_id: input.composeId,
        send_id: "hs_abcdefghijklmnopqrstuvwxyz234567",
        status: "sent_verified",
        server_accepted: true,
        sent_api_mid: "1:sent-mid",
        sent_rfc_message_id: "<sent@example.test>",
        verification: { ok: true, attempts: 1, failures: [] },
        session: composeService.getSession(input.composeId),
        attempt: null,
      };
    },
    getSendAttempt(input) {
      calls.push(["get", input]);
      return { compose_id: input.composeId, send_id: input.sendId, status: "sent_unverified" };
    },
    async verify(input) {
      calls.push(["verify", input]);
      return { compose_id: input.composeId, send_id: input.sendId, status: "sent_verified" };
    },
  };
  const app = await buildWebuiServer({
    db,
    distDir,
    humanComposeService: composeService,
    humanComposeSendService,
    localSessionHosts: [HOST],
  });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return { app, composeService, calls };
}

async function sessionCookie(app) {
  const page = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  const response = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: { host: HOST, origin: ORIGIN, "content-type": "application/json", "x-zymail-ui": "1", "sec-fetch-site": "same-origin" },
    payload: { nonce },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.headers["set-cookie"].split(";", 1)[0];
}

function headers(cookie) {
  return { host: HOST, cookie, origin: ORIGIN, "content-type": "application/json", "x-zymail-ui": "1", "sec-fetch-site": "same-origin" };
}

test("human send routes pass only the saved version and expose verification outcomes", async (t) => {
  const { app, composeService, calls } = await fixture(t);
  const cookie = await sessionCookie(app);
  const created = await composeService.createSession({
    request_id: newPublicId("req"),
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "主题",
    html_body: "<p>正文</p>",
  });
  const sendId = newPublicId("req");
  const sendResponse = await app.inject({
    method: "POST",
    url: `/api/compose-sessions/${created.compose_id}/send`,
    headers: headers(cookie),
    payload: { request_id: sendId, expected_version: created.version },
  });
  assert.equal(sendResponse.statusCode, 200, sendResponse.body);
  assert.equal(sendResponse.json().status, "sent_verified");
  assert.deepEqual(calls[0], ["send", {
    composeId: created.compose_id,
    expectedVersion: created.version,
    requestId: sendId,
    force: false,
  }]);

  const attemptResponse = await app.inject({
    method: "GET",
    url: `/api/compose-sessions/${created.compose_id}/send/hs_abcdefghijklmnopqrstuvwxyz234567`,
    headers: { host: HOST, cookie },
  });
  assert.equal(attemptResponse.statusCode, 200);
  assert.equal(attemptResponse.json().status, "sent_unverified");

  const verifyResponse = await app.inject({
    method: "POST",
    url: `/api/compose-sessions/${created.compose_id}/send/hs_abcdefghijklmnopqrstuvwxyz234567/verify`,
    headers: headers(cookie),
    payload: {},
  });
  assert.equal(verifyResponse.statusCode, 200);
  assert.equal(verifyResponse.json().status, "sent_verified");
  assert.equal(calls[2][0], "verify");
});

test("human send route rejects approval and thread fields", async (t) => {
  const { app } = await fixture(t);
  const cookie = await sessionCookie(app);
  const response = await app.inject({
    method: "POST",
    url: `/api/compose-sessions/${newPublicId("hc")}/send`,
    headers: headers(cookie),
    payload: {
      request_id: newPublicId("req"),
      expected_version: 1,
      approval_token: "zat_v1_should-not-be-accepted",
      reply_to_api_mid: "1:thread",
    },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().code, "COMPOSE_INPUT_INVALID");
});
