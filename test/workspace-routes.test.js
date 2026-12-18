/**
 * The workspace HTTP surface that survives epoch 2, tested over the real server.
 *
 * Everything else this file used to exercise -- the candidate review queue,
 * shadow runs, projections, the resource catalogue, exports, evidence lookup,
 * the workspace search index and the audit browse -- was retired with its
 * tables. What is left is the situation surface, which the WebUI still calls
 * on every attempt to group mail, so the guarantees the old suite made about
 * grouping mail have to keep holding: a local session on every read, same
 * origin on every mutation, cursors that bind their filters, and a stable
 * snapshot while paging.
 *
 * The route-level retirement itself is not re-asserted here. T27 pins the
 * per-route disposition against the built server, which is a stronger check
 * than asking this fixture whether the server happens to answer 410 or 404.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildWebuiServer } from "../src/webui/server.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createAuditService } from "../src/workspace/audit.js";
import { createSituationService } from "../src/workspace/situations.js";
import { newPublicId } from "../src/workspace/ids.js";

const HOST = "127.0.0.1:12345";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zy-workspace-routes-"));
  const distDir = join(root, "dist");
  await mkdir(distDir);
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body><div id=\"root\"></div></body></html>");
  const db = createDatabase(":memory:");
  initSchema(db);
  const auditService = createAuditService({ db });
  const situationService = createSituationService({ db, audit: auditService });
  const app = await buildWebuiServer({
    db,
    distDir,
    workspaceAuditService: auditService,
    workspaceSituationService: situationService,
    localSessionHosts: [HOST],
  });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return { app, db, situationService, auditService };
}

async function sessionCookie(app) {
  const page = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const response = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: { host: HOST, "content-type": "application/json", "x-zymail-ui": "1", "sec-fetch-site": "same-origin" },
    payload: { nonce },
  });
  assert.equal(response.statusCode, 200);
  return response.headers["set-cookie"].split(";", 1)[0];
}

function mutationHeaders(cookie) {
  return {
    host: HOST,
    cookie,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    origin: `http://${HOST}`,
  };
}

test("Situation routes enforce LocalSession and support create, list, update, links, and history readback", async (t) => {
  const { app, db } = await fixture(t);
  const anonymous = await app.inject({ method: "GET", url: "/api/workspace/situations", headers: { host: HOST } });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.json().code, "LOCAL_SESSION_REQUIRED");

  const cookie = await sessionCookie(app);
  const headers = mutationHeaders(cookie);
  const email = db.prepare("INSERT INTO emails (subject, thread_id) VALUES (?, ?) RETURNING id").get("Situation route email", "situation-route-thread");
  const createRequestId = newPublicId("req");
  const created = await app.inject({
    method: "POST",
    url: "/api/workspace/situations",
    headers,
    payload: {
      request_id: createRequestId,
      title: "Route Situation",
      description: "Created through the protected workspace API.",
      priority: "P0",
      status: "active",
      email_ids: [],
      thread_ids: [],
    },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers["x-request-id"], createRequestId);
  assert.equal(created.json().request_id, createRequestId);
  assert.equal(created.json().situation.status, "active");
  assert.deepEqual(created.json().links, { email_ids: [], thread_ids: [] });
  const situationId = created.json().situation.situation_id;

  const listed = await app.inject({ method: "GET", url: "/api/workspace/situations?status=active&priority=P0", headers: { host: HOST, cookie } });
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(Object.keys(listed.json()).sort(), ["data", "degraded", "next_page_token", "request_id", "snapshot_version"].sort());
  assert.equal(listed.json().next_page_token, null);
  assert.equal(listed.json().data[0].situation_id, situationId);

  const detail = await app.inject({ method: "GET", url: `/api/workspace/situations/${situationId}`, headers: { host: HOST, cookie } });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.headers["x-request-id"], detail.json().request_id);
  assert.equal(detail.json().situation.situation_id, situationId);
  assert.equal(detail.json().history.length, 1);

  const updateRequestId = newPublicId("req");
  const updated = await app.inject({
    method: "PATCH",
    url: `/api/workspace/situations/${situationId}`,
    headers,
    payload: {
      request_id: updateRequestId,
      expected_version: 1,
      status: "waiting",
      waiting_on: "Finance",
      reason: "Awaiting confirmation",
    },
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.headers["x-request-id"], updateRequestId);
  assert.equal(updated.json().situation.version, 2);
  assert.equal(updated.json().situation.status, "waiting");
  assert.equal(updated.json().history.next_status, "waiting");

  const attachEmailRequestId = newPublicId("req");
  const attachedEmail = await app.inject({
    method: "POST",
    url: `/api/workspace/situations/${situationId}/emails`,
    headers,
    payload: { request_id: attachEmailRequestId, expected_version: 2, email_id: email.id },
  });
  assert.equal(attachedEmail.statusCode, 200);
  assert.equal(attachedEmail.json().situation.version, 3);
  assert.deepEqual(attachedEmail.json().links.email_ids, [email.id]);

  const attachThreadRequestId = newPublicId("req");
  const attachedThread = await app.inject({
    method: "POST",
    url: `/api/workspace/situations/${situationId}/threads`,
    headers,
    payload: { request_id: attachThreadRequestId, expected_version: 3, thread_id: "situation-route-thread" },
  });
  assert.deepEqual(attachedThread.json().links.thread_ids, ["situation-route-thread"]);

  const reviewRequestId = newPublicId("req");
  const reviewed = await app.inject({
    method: "POST",
    url: `/api/workspace/situations/${situationId}/review`,
    headers,
    payload: { request_id: reviewRequestId, expected_version: 4, observed_inbound_id: email.id },
  });
  assert.equal(reviewed.statusCode, 200);
  assert.equal(reviewed.headers["x-request-id"], reviewRequestId);
  assert.equal(reviewed.json().situation.reviewed_inbound_id, email.id);
  assert.equal(reviewed.json().situation.version, 5);

  db.prepare("INSERT INTO action_items (id, email_id, description, status, situation_id, version) VALUES (999, ?, 'Pending action', 'pending', ?, 0)").run(email.id, situationId);
  const blockComplete = await app.inject({
    method: "PATCH",
    url: `/api/workspace/situations/${situationId}`,
    headers,
    payload: {
      request_id: newPublicId("req"),
      expected_version: 5,
      status: "completed",
    },
  });
  assert.equal(blockComplete.statusCode, 409);
  assert.equal(blockComplete.json().code, "SITUATION_HAS_PENDING_ACTIONS");

  const history = await app.inject({ method: "GET", url: `/api/workspace/situations/${situationId}/history`, headers: { host: HOST, cookie } });
  assert.equal(history.statusCode, 200);
  assert.equal(history.json().next_page_token, null);
  assert.deepEqual(history.json().data.map((entry) => entry.next_status), ["active", "waiting"]);

  const finalDetail = await app.inject({ method: "GET", url: `/api/workspace/situations/${situationId}`, headers: { host: HOST, cookie } });
  assert.equal(finalDetail.statusCode, 200);
  assert.equal(finalDetail.json().situation.version, 5);
  assert.equal(finalDetail.json().situation.reviewed_inbound_id, email.id);
  assert.deepEqual(finalDetail.json().links, { email_ids: [email.id], thread_ids: ["situation-route-thread"] });
  assert.deepEqual(finalDetail.json().history, history.json().data);
});

test("Situation mutation routes reject unsafe requests and preserve idempotent replay", async (t) => {
  const { app } = await fixture(t);
  const cookie = await sessionCookie(app);
  const headers = mutationHeaders(cookie);
  const requestId = newPublicId("req");
  const payload = { request_id: requestId, title: "Idempotent Situation", description: "Replay me.", email_ids: [], thread_ids: [] };
  const first = await app.inject({ method: "POST", url: "/api/workspace/situations", headers, payload });
  assert.equal(first.statusCode, 201);
  const replay = await app.inject({ method: "POST", url: "/api/workspace/situations", headers, payload });
  assert.equal(replay.statusCode, 201);
  assert.deepEqual(replay.json(), first.json());

  const unknownBody = await app.inject({ method: "POST", url: "/api/workspace/situations", headers, payload: { ...payload, actor: "spoofed" } });
  assert.equal(unknownBody.statusCode, 400);
  assert.equal(unknownBody.json().code, "SITUATION_CREATE_REQUEST_INVALID");

  const stale = await app.inject({
    method: "PATCH",
    url: `/api/workspace/situations/${first.json().situation.situation_id}`,
    headers,
    payload: { request_id: newPublicId("req"), expected_version: 999, title: "stale" },
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, "VERSION_CONFLICT");

  const crossSite = await app.inject({
    method: "PATCH",
    url: `/api/workspace/situations/${first.json().situation.situation_id}`,
    headers: { ...headers, origin: "http://evil.invalid", "sec-fetch-site": "cross-site" },
    payload: { request_id: newPublicId("req"), expected_version: 1, title: "blocked" },
  });
  assert.equal(crossSite.statusCode, 403);
  assert.equal(crossSite.json().code, "SAME_ORIGIN_REQUIRED");

  const nonJson = await app.inject({
    method: "POST",
    url: "/api/workspace/situations",
    headers: { ...headers, "content-type": "text/plain" },
    payload: JSON.stringify(payload),
  });
  assert.equal(nonJson.statusCode, 415);
  assert.equal(nonJson.json().code, "CONTENT_TYPE_INVALID");

  const unknownQuery = await app.inject({ method: "GET", url: "/api/workspace/situations?unexpected=value", headers: { host: HOST, cookie } });
  assert.equal(unknownQuery.statusCode, 400);
  assert.equal(unknownQuery.json().code, "SITUATION_FILTERS_INVALID");

  const crossSiteReview = await app.inject({
    method: "POST",
    url: `/api/workspace/situations/${first.json().situation.situation_id}/review`,
    headers: { ...headers, origin: "http://evil.invalid", "sec-fetch-site": "cross-site" },
    payload: { request_id: newPublicId("req"), expected_version: 1, observed_inbound_id: 1 },
  });
  assert.equal(crossSiteReview.statusCode, 403);
  assert.equal(crossSiteReview.json().code, "SAME_ORIGIN_REQUIRED");

  const unauthenticatedReview = await app.inject({
    method: "POST",
    url: `/api/workspace/situations/${first.json().situation.situation_id}/review`,
    headers: { host: HOST },
    payload: { request_id: newPublicId("req"), expected_version: 1, observed_inbound_id: 1 },
  });
  assert.equal(unauthenticatedReview.statusCode, 401);
  assert.equal(unauthenticatedReview.json().code, "LOCAL_SESSION_REQUIRED");
});

function createTestSituation(situationService, title, { priority = "P1", status = "active" } = {}) {
  return situationService.create({
    request_id: newPublicId("req"),
    actor: "route-test",
    title,
    description: "",
    priority,
    status,
    email_ids: [],
    thread_ids: [],
  }).situation;
}

test("Situation collection paginates in stable ID order with a fixed snapshot", async (t) => {
  const { app, db, situationService } = await fixture(t);
  const cookie = await sessionCookie(app);
  const situations = [
    createTestSituation(situationService, "Page Situation A"),
    createTestSituation(situationService, "Page Situation B"),
    createTestSituation(situationService, "Page Situation C"),
    createTestSituation(situationService, "Page Situation D"),
  ].sort((left, right) => left.situation_id.localeCompare(right.situation_id));
  const before = {
    generation: db.prepare("SELECT value FROM webui_meta WHERE key = 'workspace_generation'").get().value,
    situations: db.prepare("SELECT COUNT(*) AS count FROM situations").get().count,
    events: db.prepare("SELECT COUNT(*) AS count FROM workspace_events").get().count,
  };

  const first = await app.inject({ method: "GET", url: "/api/workspace/situations?page_size=2", headers: { host: HOST, cookie } });
  assert.equal(first.statusCode, 200);
  const firstBody = first.json();
  assert.deepEqual(firstBody.data.map((item) => item.situation_id), situations.slice(0, 2).map((item) => item.situation_id));
  assert.equal(typeof firstBody.next_page_token, "string");
  assert.equal(firstBody.snapshot_version, Number(before.generation));

  const second = await app.inject({
    method: "GET",
    url: `/api/workspace/situations?page_size=2&page_token=${encodeURIComponent(firstBody.next_page_token)}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(second.statusCode, 200);
  const secondBody = second.json();
  assert.deepEqual(secondBody.data.map((item) => item.situation_id), situations.slice(2).map((item) => item.situation_id));
  assert.equal(secondBody.next_page_token, null);
  assert.equal(secondBody.snapshot_version, firstBody.snapshot_version);
  assert.equal(new Set([...firstBody.data, ...secondBody.data].map((item) => item.situation_id)).size, situations.length);

  assert.deepEqual({
    generation: db.prepare("SELECT value FROM webui_meta WHERE key = 'workspace_generation'").get().value,
    situations: db.prepare("SELECT COUNT(*) AS count FROM situations").get().count,
    events: db.prepare("SELECT COUNT(*) AS count FROM workspace_events").get().count,
  }, before);
});

test("Situation page tokens bind status, priority, and after filters", async (t) => {
  const { app, situationService } = await fixture(t);
  const cookie = await sessionCookie(app);
  const situations = [
    createTestSituation(situationService, "Filtered Situation A", { priority: "P0" }),
    createTestSituation(situationService, "Filtered Situation B", { priority: "P0" }),
    createTestSituation(situationService, "Filtered Situation C", { priority: "P1" }),
  ].sort((left, right) => left.situation_id.localeCompare(right.situation_id));
  const matching = situations.filter((item) => item.priority === "P0");
  const first = await app.inject({
    method: "GET",
    url: "/api/workspace/situations?status=active&priority=P0&page_size=1",
    headers: { host: HOST, cookie },
  });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().data[0].situation_id, matching[0].situation_id);
  assert.equal(typeof first.json().next_page_token, "string");

  const token = encodeURIComponent(first.json().next_page_token);
  const mismatchedFilter = await app.inject({
    method: "GET",
    url: `/api/workspace/situations?status=active&priority=P1&page_size=1&page_token=${token}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(mismatchedFilter.statusCode, 400);
  assert.equal(mismatchedFilter.json().code, "INVALID_PAGE_TOKEN");

  const after = situations[0].situation_id;
  const afterFirst = await app.inject({
    method: "GET",
    url: `/api/workspace/situations?after=${after}&page_size=1`,
    headers: { host: HOST, cookie },
  });
  assert.equal(afterFirst.statusCode, 200);
  assert.equal(afterFirst.json().data[0].situation_id, situations[1].situation_id);
  assert.equal(typeof afterFirst.json().next_page_token, "string");
  const afterToken = encodeURIComponent(afterFirst.json().next_page_token);

  const mismatchedAfter = await app.inject({
    method: "GET",
    url: `/api/workspace/situations?after=${situations[1].situation_id}&page_size=1&page_token=${afterToken}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(mismatchedAfter.statusCode, 400);
  assert.equal(mismatchedAfter.json().code, "INVALID_PAGE_TOKEN");

  const afterSecond = await app.inject({
    method: "GET",
    url: `/api/workspace/situations?after=${after}&page_size=1&page_token=${afterToken}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(afterSecond.statusCode, 200);
  assert.equal(afterSecond.json().data[0].situation_id, situations[2].situation_id);
});

test("Situation pagination rejects malformed query and stale tokens before listing", async (t) => {
  const { app, db, situationService } = await fixture(t);
  const cookie = await sessionCookie(app);
  createTestSituation(situationService, "Token Situation A");
  createTestSituation(situationService, "Token Situation B");
  const first = await app.inject({ method: "GET", url: "/api/workspace/situations?page_size=1", headers: { host: HOST, cookie } });
  assert.equal(first.statusCode, 200);
  const token = first.json().next_page_token;

  const unknown = await app.inject({ method: "GET", url: "/api/workspace/situations?unexpected=value", headers: { host: HOST, cookie } });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.json().code, "SITUATION_FILTERS_INVALID");
  const duplicate = await app.inject({ method: "GET", url: "/api/workspace/situations?status=active&status=active", headers: { host: HOST, cookie } });
  assert.equal(duplicate.statusCode, 400);
  assert.equal(duplicate.json().code, "SITUATION_FILTERS_INVALID");
  const invalidSize = await app.inject({ method: "GET", url: "/api/workspace/situations?page_size=0", headers: { host: HOST, cookie } });
  assert.equal(invalidSize.statusCode, 400);
  assert.equal(invalidSize.json().code, "PAGE_SIZE_INVALID");
  const invalidToken = await app.inject({ method: "GET", url: "/api/workspace/situations?page_token=malformed", headers: { host: HOST, cookie } });
  assert.equal(invalidToken.statusCode, 400);
  assert.equal(invalidToken.json().code, "INVALID_PAGE_TOKEN");

  const snapshot = Number(db.prepare("SELECT value FROM webui_meta WHERE key = 'workspace_generation'").get().value);
  db.prepare("UPDATE webui_meta SET value = ? WHERE key = 'workspace_generation'").run(String(snapshot + 1));
  const staleToken = await app.inject({
    method: "GET",
    url: `/api/workspace/situations?page_size=1&page_token=${encodeURIComponent(token)}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(staleToken.statusCode, 400);
  assert.equal(staleToken.json().code, "INVALID_PAGE_TOKEN");
});
