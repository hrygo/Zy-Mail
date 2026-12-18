import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildWebuiServer } from "../src/webui/server.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { WorkspaceError } from "../src/workspace/errors.js";
import { newPublicId } from "../src/workspace/ids.js";

const HOST = "127.0.0.1:12345";
const CONTEXT_ID = "ctx_abcdefghijklmnopqrstuvwxyz";
const SITUATION_ID = "sit_abcdefghijklmnopqrstuvwxyz";
const KNOWLEDGE_ID = "kn_abcdefghijklmnopqrstuvwxyz";
const REVISION_ID = "kr_abcdefghijklmnopqrstuvwxyz";
const EVENT_ID = "ce_abcdefghijklmnopqrstuvwxyz";
const REQUEST_ID = "req_abcdefghijklmnopqrstuvwxyz";
const NOW = "2026-09-05T00:00:00.000Z";

const context = {
  schema_version: 1,
  context_id: CONTEXT_ID,
  version: 3,
  kind: "project",
  title: "预算项目",
  summary: "等待预算确认",
  status: "active",
  situation_count: 1,
  knowledge_count: 1,
  created_at: NOW,
  updated_at: NOW,
};

const event = {
  schema_version: 1,
  event_id: EVENT_ID,
  context_id: CONTEXT_ID,
  version: 3,
  event_type: "knowledge_linked",
  actor: "local_user",
  reason: "补充关联",
  created_at: NOW,
};

function serviceFixture() {
  const calls = [];
  const service = {
    list(filters) {
      calls.push(["list", filters]);
      return [{ ...context, private_path: "/tmp/secret" }];
    },
    get(input) {
      calls.push(["get", input]);
      return {
        context: { ...context, body_markdown: "private context body", object_key: "private-key" },
        linked_situations: [{
          schema_version: 1,
          situation_id: SITUATION_ID,
          version: 2,
          title: "待确认事项",
          priority: "P1",
          status: "waiting",
          deadline_at: null,
          next_follow_up_at: NOW,
          updated_at: NOW,
          description: "private situation body",
          api_mid: "remote-mid",
        }],
        linked_knowledge: [{
          schema_version: 1,
          entry_id: KNOWLEDGE_ID,
          version: 1,
          kind: "analysis",
          sensitivity: "sensitive",
          status: "active",
          updated_at: NOW,
          current_revision: {
            revision_id: REVISION_ID,
            revision_no: 1,
            title: "分析标题",
            created_at: NOW,
            claim: "private claim",
            body_markdown: "private knowledge body",
            path: "/private/knowledge",
          },
        }],
        derived_mail_thread_evidence: {
          email_ids: [1],
          thread_ids: ["thread-context"],
          email_count: 1,
          thread_count: 1,
          raw_body: "private mail body",
        },
        timeline: [{ ...event, payload_json: "private audit payload" }],
        path: "/private/context",
      };
    },
    timeline(input) {
      calls.push(["timeline", input]);
      return [{ ...event, token: "private-token" }];
    },
    create(input) {
      calls.push(["create", input]);
      return { context, event: { ...event, event_type: "created" }, audit_event_id: "evt_abcdefghijklmnopqrstuvwxyz", request_id: input.request_id, token: "private-token" };
    },
    revise(input) {
      calls.push(["revise", input]);
      return { context, event, audit_event_id: "evt_abcdefghijklmnopqrstuvwxyz", request_id: input.request_id, path: "/private/context" };
    },
    link(input) {
      calls.push(["link", input]);
      return { context, event, audit_event_id: "evt_abcdefghijklmnopqrstuvwxyz", request_id: input.request_id, body: "private" };
    },
    unlink(input) {
      calls.push(["unlink", input]);
      return { context, event, audit_event_id: "evt_abcdefghijklmnopqrstuvwxyz", request_id: input.request_id, object_key: "private" };
    },
  };
  return { service, calls };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zy-context-routes-"));
  const distDir = join(root, "dist");
  await mkdir(distDir);
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body></body></html>");
  const db = createDatabase(":memory:");
  initSchema(db);
  const { service, calls } = serviceFixture();
  const app = await buildWebuiServer({
    db,
    distDir,
    workspaceContextService: service,
    localSessionHosts: [HOST],
  });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return { app, calls, service };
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

function mutationHeaders(cookie, overrides = {}) {
  return {
    host: HOST,
    cookie,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    origin: `http://${HOST}`,
    ...overrides,
  };
}

test("Context HTTP routes require the local session for reads and writes", async (t) => {
  const { app } = await fixture(t);
  const unauthenticated = await app.inject({ method: "GET", url: "/api/workspace/contexts", headers: { host: HOST } });
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(unauthenticated.json().code, "LOCAL_SESSION_REQUIRED");

  const cookie = await sessionCookie(app);
  const wrongHost = await app.inject({ method: "GET", url: "/api/workspace/contexts", headers: { host: "127.0.0.1:12346", cookie } });
  assert.equal(wrongHost.statusCode, 403);
  assert.equal(wrongHost.json().code, "INVALID_HOST");

  const list = await app.inject({ method: "GET", url: "/api/workspace/contexts", headers: { host: HOST, cookie } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.headers["cache-control"], "no-store");
  assert.equal(list.json().data[0].context_id, CONTEXT_ID);
});

test("Context routes adapt CRUD, timeline, and link operations with path context IDs", async (t) => {
  const { app, calls } = await fixture(t);
  const cookie = await sessionCookie(app);
  const list = await app.inject({
    method: "GET",
    url: "/api/workspace/contexts?kind=project&status=active&query=%E9%A2%84%E7%AE%97&page_size=10&after=" + CONTEXT_ID,
    headers: { host: HOST, cookie },
  });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(calls[0], ["list", { kind: "project", status: "active", query: "预算", after: CONTEXT_ID, limit: 10 }]);

  const created = await app.inject({
    method: "POST",
    url: "/api/workspace/contexts",
    headers: mutationHeaders(cookie),
    payload: { request_id: REQUEST_ID, kind: "project", title: "预算项目", summary: "摘要", reason: "初始化" },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().request_id, REQUEST_ID);
  assert.equal(calls[1][0], "create");
  assert.equal(calls[1][1].actor, "local_user");

  const detail = await app.inject({ method: "GET", url: `/api/workspace/contexts/${CONTEXT_ID}`, headers: { host: HOST, cookie } });
  assert.equal(detail.statusCode, 200);
  const detailBody = detail.json();
  assert.equal(detailBody.context.context_id, CONTEXT_ID);
  assert.equal(detailBody.linked_knowledge[0].current_revision.title, "分析标题");
  assert.equal(detailBody.linked_knowledge[0].sensitivity, "confidential");
  assert.equal("body_markdown" in detailBody.context, false);
  assert.equal("description" in detailBody.linked_situations[0], false);
  assert.equal("claim" in detailBody.linked_knowledge[0].current_revision, false);
  assert.equal("raw_body" in detailBody.derived_mail_thread_evidence, false);
  assert.equal("path" in detailBody, false);
  assert.equal("payload_json" in detailBody.timeline[0], false);

  const revised = await app.inject({
    method: "PATCH",
    url: `/api/workspace/contexts/${CONTEXT_ID}`,
    headers: mutationHeaders(cookie),
    payload: { request_id: REQUEST_ID, expected_version: 3, summary: "更新" },
  });
  assert.equal(revised.statusCode, 200);
  assert.equal(calls.find(([name]) => name === "revise")[1].context_id, CONTEXT_ID);
  assert.equal(calls.find(([name]) => name === "revise")[1].actor, "local_user");

  const timeline = await app.inject({ method: "GET", url: `/api/workspace/contexts/${CONTEXT_ID}/timeline?page_size=20&after=${EVENT_ID}`, headers: { host: HOST, cookie } });
  assert.equal(timeline.statusCode, 200);
  assert.deepEqual(calls.find(([name]) => name === "timeline")[1], { context_id: CONTEXT_ID, after: EVENT_ID, limit: 20 });
  assert.equal("token" in timeline.json().data[0], false);

  for (const operation of ["links", "unlink"]) {
    const response = await app.inject({
      method: "POST",
      url: `/api/workspace/contexts/${CONTEXT_ID}/${operation}`,
      headers: mutationHeaders(cookie),
      payload: { request_id: newPublicId("req"), expected_version: 3, target: { type: "situation", id: SITUATION_ID } },
    });
    assert.equal(response.statusCode, 200);
    assert.equal("body" in response.json(), false);
    const call = calls.findLast(([name]) => name === (operation === "links" ? "link" : "unlink"));
    assert.equal(call[1].context_id, CONTEXT_ID);
    assert.equal(call[1].actor, "local_user");
  }
});

test("Context mutations reject unsafe guards, unknown fields, and invalid IDs before service calls", async (t) => {
  const { app, calls } = await fixture(t);
  const cookie = await sessionCookie(app);
  const before = calls.length;
  const missingGuard = await app.inject({
    method: "POST",
    url: "/api/workspace/contexts",
    headers: { host: HOST, cookie, "content-type": "application/json" },
    payload: { request_id: REQUEST_ID, kind: "project", title: "不应写入" },
  });
  assert.equal(missingGuard.statusCode, 403);
  assert.equal(missingGuard.json().code, "SAME_ORIGIN_REQUIRED");

  const unknown = await app.inject({
    method: "POST",
    url: "/api/workspace/contexts",
    headers: mutationHeaders(cookie),
    payload: { request_id: REQUEST_ID, kind: "project", title: "不应写入", actor: "spoofed" },
  });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.json().code, "CONTEXT_CREATE_REQUEST_INVALID");

  const badId = await app.inject({
    method: "PATCH",
    url: "/api/workspace/contexts/not-a-context",
    headers: mutationHeaders(cookie),
    payload: { request_id: REQUEST_ID, expected_version: 1, title: "不应写入" },
  });
  assert.equal(badId.statusCode, 400);
  assert.equal(badId.json().code, "CONTEXT_ID_INVALID");

  const badQuery = await app.inject({ method: "GET", url: "/api/workspace/contexts?unexpected=x", headers: { host: HOST, cookie } });
  assert.equal(badQuery.statusCode, 400);
  assert.equal(badQuery.json().code, "CONTEXT_QUERY_INVALID");
  assert.equal(calls.length, before);
});

test("Context route preserves domain conflicts and keeps the response DTO bounded", async (t) => {
  const { app, calls } = await fixture(t);
  const cookie = await sessionCookie(app);
  const conflict = new WorkspaceError("CONTEXT_VERSION_CONFLICT", "Context is stale", { status: 409, details: { current_version: 4 } });
  const original = calls.find(([name]) => name === "revise");
  assert.equal(original, undefined);

  const serviceCallCount = calls.length;
  const response = await app.inject({
    method: "PATCH",
    url: `/api/workspace/contexts/${CONTEXT_ID}`,
    headers: mutationHeaders(cookie),
    payload: { request_id: newPublicId("req"), expected_version: 1, title: "冲突" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.length, serviceCallCount + 1);

  const { service } = serviceFixture();
  service.revise = () => { throw conflict; };
  const root = await mkdtemp(join(tmpdir(), "zy-context-conflict-"));
  const distDir = join(root, "dist");
  await mkdir(distDir);
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body></body></html>");
  const db2 = createDatabase(":memory:");
  initSchema(db2);
  const app2 = await buildWebuiServer({ db: db2, distDir, workspaceContextService: service, localSessionHosts: [HOST] });
  t.after(async () => { await app2.close(); db2.close(); });
  const cookie2 = await sessionCookie(app2);
  const conflictResponse = await app2.inject({
    method: "PATCH",
    url: `/api/workspace/contexts/${CONTEXT_ID}`,
    headers: mutationHeaders(cookie2),
    payload: { request_id: newPublicId("req"), expected_version: 1, title: "冲突" },
  });
  assert.equal(conflictResponse.statusCode, 409);
  assert.equal(conflictResponse.json().code, "CONTEXT_VERSION_CONFLICT");
  assert.deepEqual(conflictResponse.json().details, { current_version: 4 });
});

test("Context detail route enforces its public collection limit and preserves totals", async (t) => {
  const { app, service } = await fixture(t);
  const cookie = await sessionCookie(app);
  const base = service.get({ context_id: CONTEXT_ID });
  service.get = () => ({
    ...base,
    linked_situations: Array.from({ length: 250 }, (_, index) => ({
      ...base.linked_situations[0],
      situation_id: `sit_${String(index + 2).padStart(1, "2")}${"a".repeat(24)}`,
    })),
    linked_knowledge: Array.from({ length: 250 }, (_, index) => ({
      ...base.linked_knowledge[0],
      entry_id: `kn_${String(index + 2).padStart(1, "2")}${"a".repeat(24)}`,
    })),
    derived_mail_thread_evidence: {
      email_ids: Array.from({ length: 250 }, (_, index) => index + 1),
      thread_ids: Array.from({ length: 250 }, (_, index) => `thread-${index}`),
      email_count: 250,
      thread_count: 250,
    },
    timeline: Array.from({ length: 250 }, (_, index) => ({
      ...base.timeline[0],
      event_id: `ce_${String(index + 2).padStart(1, "2")}${"a".repeat(24)}`,
    })),
  });

  const response = await app.inject({ method: "GET", url: `/api/workspace/contexts/${CONTEXT_ID}`, headers: { host: HOST, cookie } });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.linked_situations.length, 50);
  assert.equal(body.linked_knowledge.length, 50);
  assert.equal(body.derived_mail_thread_evidence.email_ids.length, 50);
  assert.equal(body.derived_mail_thread_evidence.thread_ids.length, 50);
  assert.equal(body.derived_mail_thread_evidence.email_count, 250);
  assert.equal(body.derived_mail_thread_evidence.thread_count, 250);
  assert.equal(body.timeline.length, 50);
  assert.equal("detail" in body, false);
});
