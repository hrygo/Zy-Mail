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
  const root = await mkdtemp(join(tmpdir(), "zy-compose-routes-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
  initSchema(db);
  const humanComposeService = createHumanComposeService({
    db,
    storageRoot: join(root, "compose"),
    sender: { name: "Zy User", email: "zy@example.test" },
  });
  const app = await buildWebuiServer({ db, distDir, humanComposeService, localSessionHosts: [HOST] });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return { app, db };
}

async function sessionCookie(app) {
  const page = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const response = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: {
      host: HOST,
      origin: ORIGIN,
      "content-type": "application/json",
      "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin",
    },
    payload: { nonce },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.headers["set-cookie"].split(";", 1)[0];
}

function jsonHeaders(cookie, overrides = {}) {
  return {
    host: HOST,
    cookie,
    origin: ORIGIN,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    ...overrides,
  };
}

function binaryHeaders(cookie, overrides = {}) {
  return {
    host: HOST,
    cookie,
    origin: ORIGIN,
    "content-type": "application/octet-stream",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    ...overrides,
  };
}

function sessionInput(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "新邮件",
    html_body: "<p>正文</p>",
    ...overrides,
  };
}

function seedSourceEmail(db) {
  const result = db.prepare(`
    INSERT INTO emails (
      message_id, subject, from_addr, from_name, to_addr, cc_addr, date,
      api_mid, to_list, cc_list, direction
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "<source@example.test>",
    "原始主题",
    "alice@example.test",
    "Alice",
    "Zy User <zy@example.test>, Bob <bob@example.test>",
    "Carol <carol@example.test>",
    "2026-09-13T09:00:00.000Z",
    "2:source-api-mid",
    JSON.stringify(["Zy User <zy@example.test>", "Bob <bob@example.test>"]),
    JSON.stringify(["Carol <carol@example.test>"]),
    "inbound",
  );
  return Number(result.lastInsertRowid);
}

test("compose session reads require local host and session", async (t) => {
  const { app } = await fixture(t);
  const invalidHost = await app.inject({ method: "GET", url: "/api/compose-sessions", headers: { host: "localhost:12345" } });
  assert.equal(invalidHost.statusCode, 403);
  assert.equal(invalidHost.json().code, "INVALID_HOST");
  assert.equal(invalidHost.headers["cache-control"], "no-store");

  const missingSession = await app.inject({ method: "GET", url: "/api/compose-sessions", headers: { host: HOST } });
  assert.equal(missingSession.statusCode, 401);
  assert.equal(missingSession.json().code, "LOCAL_SESSION_REQUIRED");
});

test("create carries the first-written content and replays the same draft for one request id", async (t) => {
  const { app, db } = await fixture(t);
  const cookie = await sessionCookie(app);
  // 前端把「第一次保存」实现为「建行并带上内容」：响应必须把这份内容带回来，
  // 否则渲染层会以为这份内容还没保存，随后的重试就会再建一行草稿。
  const input = sessionInput({ subject: "第一段就写了主题", html_body: "<p>第一段正文</p>" });
  const first = await app.inject({
    method: "POST",
    url: "/api/compose-sessions",
    headers: jsonHeaders(cookie),
    payload: input,
  });
  assert.equal(first.statusCode, 201, first.body);
  const created = first.json();
  assert.equal(created.version, 1);
  assert.equal(created.subject, "第一段就写了主题");
  assert.equal(created.html_body, "<p>第一段正文</p>");
  assert.deepEqual(created.to, ["recipient@example.test"]);

  const replay = await app.inject({
    method: "POST",
    url: "/api/compose-sessions",
    headers: jsonHeaders(cookie),
    payload: input,
  });
  assert.equal(replay.statusCode, 201, replay.body);
  assert.equal(replay.json().compose_id, created.compose_id);
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM human_compose_sessions").get().total, 1);
});

test("compose session routes create, save, binary-stage, and discard independently", async (t) => {
  const { app, db } = await fixture(t);
  const cookie = await sessionCookie(app);
  const createdResponse = await app.inject({
    method: "POST",
    url: "/api/compose-sessions",
    headers: jsonHeaders(cookie),
    payload: sessionInput(),
  });
  assert.equal(createdResponse.statusCode, 201, createdResponse.body);
  assert.equal(createdResponse.headers["cache-control"], "no-store");
  const created = createdResponse.json();
  assert.match(created.compose_id, /^hc_[a-z2-7]{26}$/);
  assert.equal(created.status, "editing");

  const getResponse = await app.inject({
    method: "GET",
    url: `/api/compose-sessions/${created.compose_id}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(getResponse.statusCode, 200);
  assert.equal(getResponse.json().compose_id, created.compose_id);

  const updateResponse = await app.inject({
    method: "PATCH",
    url: `/api/compose-sessions/${created.compose_id}`,
    headers: jsonHeaders(cookie),
    payload: sessionInput({ request_id: newPublicId("req"), expected_version: created.version, subject: "已保存主题" }),
  });
  assert.equal(updateResponse.statusCode, 200, updateResponse.body);
  const updated = updateResponse.json();
  assert.equal(updated.version, 2);
  assert.equal(updated.subject, "已保存主题");

  const uploadResponse = await app.inject({
    method: "POST",
    url: `/api/compose-sessions/${created.compose_id}/attachments?request_id=${newPublicId("req")}&expected_version=${updated.version}&filename=${encodeURIComponent("说明.txt")}&media_type=text%2Fplain`,
    headers: binaryHeaders(cookie),
    payload: Buffer.from("attachment body"),
  });
  assert.equal(uploadResponse.statusCode, 201, uploadResponse.body);
  const staged = uploadResponse.json();
  assert.equal(staged.version, 3);
  assert.equal(staged.attachments[0].filename, "说明.txt");
  assert.equal(Object.hasOwn(staged.attachments[0], "storage_key"), false);

  const discardedResponse = await app.inject({
    method: "POST",
    url: `/api/compose-sessions/${created.compose_id}/discard`,
    headers: jsonHeaders(cookie),
    payload: { request_id: newPublicId("req"), expected_version: staged.version },
  });
  assert.equal(discardedResponse.statusCode, 200, discardedResponse.body);
  assert.equal(discardedResponse.json().status, "discarded");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 0);
});

test("compose mutations reject Agent fields and non-same-origin requests", async (t) => {
  const { app } = await fixture(t);
  const cookie = await sessionCookie(app);
  const payload = sessionInput({ approval_token: "zat_v1_forbidden" });
  const missingUiHeaders = jsonHeaders(cookie);
  delete missingUiHeaders["x-zymail-ui"];
  const response = await app.inject({
    method: "POST",
    url: "/api/compose-sessions",
    headers: missingUiHeaders,
    payload,
  });
  assert.equal(response.statusCode, 403);
  assert.equal(response.json().code, "SAME_ORIGIN_REQUIRED");

  const forbiddenField = await app.inject({
    method: "POST",
    url: "/api/compose-sessions",
    headers: jsonHeaders(cookie),
    payload,
  });
  assert.equal(forbiddenField.statusCode, 400);
  assert.equal(forbiddenField.json().code, "COMPOSE_INPUT_INVALID");
});

test("targeted human compose creates a bound reply/forward session without exposing Coremail IDs", async (t) => {
  const { app, db } = await fixture(t);
  const cookie = await sessionCookie(app);
  const sourceEmailId = seedSourceEmail(db);
  const response = await app.inject({
    method: "POST",
    url: "/api/compose-sessions",
    headers: jsonHeaders(cookie),
    payload: {
      request_id: newPublicId("req"),
      mode: "reply",
      reply_scope: "all",
      source_email_id: sourceEmailId,
    },
  });

  assert.equal(response.statusCode, 201, response.body);
  const reply = response.json();
  assert.equal(reply.intent.mode, "reply");
  assert.equal(reply.intent.reply_scope, "all");
  assert.deepEqual(reply.to, ["alice@example.test"]);
  assert.deepEqual(reply.cc, ["bob@example.test", "carol@example.test"]);
  assert.equal(Object.hasOwn(reply.intent.source, "api_mid"), false);
  assert.equal(Object.hasOwn(reply, "reply_to_api_mid"), false);

  const forbiddenUpdate = await app.inject({
    method: "PATCH",
    url: `/api/compose-sessions/${reply.compose_id}`,
    headers: jsonHeaders(cookie),
    payload: {
      request_id: newPublicId("req"),
      expected_version: reply.version,
      mode: "forward",
      to: [],
      cc: [],
      bcc: [],
      subject: "Fwd: 原始主题",
      html_body: "<p>正文</p>",
    },
  });
  assert.equal(forbiddenUpdate.statusCode, 400);
  assert.equal(forbiddenUpdate.json().code, "COMPOSE_INPUT_INVALID");
});

test("listing compose sessions prunes expired stale drafts before returning", async (t) => {
  const { app, db } = await fixture(t);
  const cookie = await sessionCookie(app);

  // 1. Create an active draft
  const activeRes = await app.inject({
    method: "POST",
    url: "/api/compose-sessions",
    headers: jsonHeaders(cookie),
    payload: {
      request_id: newPublicId("req"),
      to: ["active@example.test"],
      subject: "活跃草稿",
      html_body: "<p>正在编写中</p>",
    },
  });
  assert.equal(activeRes.statusCode, 201);
  const activeDraft = activeRes.json();

  // 2. Create a stale draft and manually set its updated_at to 40 days ago
  const staleRes = await app.inject({
    method: "POST",
    url: "/api/compose-sessions",
    headers: jsonHeaders(cookie),
    payload: {
      request_id: newPublicId("req"),
      to: ["stale@example.test"],
      subject: "陈旧草稿",
      html_body: "<p>遗忘的正文</p>",
    },
  });
  assert.equal(staleRes.statusCode, 201);
  const staleDraft = staleRes.json();
  const oldDate = new Date(Date.now() - 40 * 86400000).toISOString();
  db.prepare("UPDATE human_compose_sessions SET updated_at = ? WHERE compose_id = ?").run(oldDate, staleDraft.compose_id);

  // 3. GET /api/compose-sessions
  const listRes = await app.inject({
    method: "GET",
    url: "/api/compose-sessions?status=editing",
    headers: jsonHeaders(cookie),
  });
  assert.equal(listRes.statusCode, 200);
  const list = listRes.json();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].compose_id, activeDraft.compose_id);
  assert.ok(list.items[0].expires_at, "active draft includes expires_at");

  // Verify the stale draft was pruned to discarded in DB
  const staleDbRow = db.prepare("SELECT status FROM human_compose_sessions WHERE compose_id = ?").get(staleDraft.compose_id);
  assert.equal(staleDbRow.status, "discarded");
});
