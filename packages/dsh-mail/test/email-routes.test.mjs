/**
 * dsh-mail Host HTTP contract: connection admission first, fixed state reads,
 * whitelisted write actions, bounded JSON bodies and structured status codes.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { createEmailRoutes } from "../src/email-routes.mjs";

const GET_URL = "/api/dsh-mail/email";
const ACTION_URL = "/api/dsh-mail/email/action";

function makeRequest({ method = "GET", url = GET_URL, headers = {}, body, chunks } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  for (const [name, value] of Object.entries(headers)) req.headers[name.toLowerCase()] = value;
  req.destroy = () => {};
  setImmediate(() => {
    if (chunks !== undefined) {
      for (const chunk of chunks) req.emit("data", Buffer.from(chunk));
    } else if (body !== undefined) {
      const text = typeof body === "string" ? body : JSON.stringify(body);
      req.emit("data", Buffer.from(text));
    }
    req.emit("end");
  });
  return req;
}

function makeResponse() {
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = {};
  res.setHeader = (name, value) => { res.headers[String(name).toLowerCase()] = value; };
  res.end = (text) => { res.body = text === undefined ? "" : String(text); };
  return res;
}

async function call(route, options = {}) {
  const req = makeRequest(options);
  const res = makeResponse();
  await route(req, res);
  const text = res.body ?? "";
  let json = null;
  try { json = text === "" ? null : JSON.parse(text); } catch { json = null; }
  return { status: res.statusCode, headers: res.headers, text, json };
}

function stateStub(overrides = {}) {
  return {
    schema_version: 2,
    observed_at: "2026-01-02T03:04:05.000Z",
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    native_app: { state: "running", installed: true },
    notifications: { mail: 1 },
    recent_mails: [],
    review_drafts: [],
    next_action: { code: "OPEN" },
    ...overrides,
  };
}

function harness({ state = stateStub(), performAction, connection = { requestRejection: () => null }, maxBodyBytes = 8192 } = {}) {
  const stateCalls = [];
  const actionCalls = [];
  const setup = {
    async state(options) { stateCalls.push(options); return typeof state === "function" ? state(options) : state; },
    async performAction(action, options) {
      actionCalls.push({ action, options });
      return typeof performAction === "function" ? performAction(action, options) : { state: "ready", code: "EMAIL_ACTION_READY", action, via: "deep-link" };
    },
  };
  const route = createEmailRoutes({ setup, getConnection: () => connection, maxBodyBytes });
  return { route, stateCalls, actionCalls };
}

const mutationHeaders = {
  "x-dsh-mail-request": "1",
  "content-type": "application/json",
  "sec-fetch-site": "same-origin",
};

test("a missing or throwing connection is a 503 before any setup work runs", async () => {
  const cases = [
    { label: "null connection", getConnection: () => null },
    { label: "object without admission methods", getConnection: () => ({}) },
    { label: "throwing getConnection", getConnection: () => { throw new Error("boom"); } },
  ];
  for (const { label, getConnection } of cases) {
    const stateCalls = [];
    const setup = { state: async () => { stateCalls.push(1); return stateStub(); }, performAction: async () => ({ state: "ready" }) };
    const route = createEmailRoutes({ setup, getConnection });
    const response = await call(route);
    assert.equal(response.status, 503, label);
    assert.equal(response.json.error.code, "MAIL_CONNECTION_UNAVAILABLE", label);
    assert.equal(stateCalls.length, 0, "an unauthenticated request must not reach setup");
  }
});

test("connection admission: admit() PeerAdmission, legacy requestRejection and async fail-closed", async () => {
  const admitted = harness({ connection: { admit: () => ({ peer: { id: "peer" } }) } });
  assert.equal((await call(admitted.route)).status, 200);
  assert.equal(admitted.stateCalls.length, 1);

  const deny401 = harness({ connection: { admit: () => ({ rejection: 401 }) } });
  const denied = await call(deny401.route);
  assert.equal(denied.status, 401);
  assert.equal(denied.json.error.code, "MAIL_REQUEST_REJECTED");
  assert.equal(deny401.stateCalls.length, 0);

  const legacy = harness({ connection: { requestRejection: () => null } });
  assert.equal((await call(legacy.route)).status, 200);

  const legacyReject = harness({ connection: { requestRejection: () => ({ status: 401, code: "NO_PEER" }) } });
  const rejected = await call(legacyReject.route);
  assert.equal(rejected.status, 401);
  assert.equal(rejected.json.error.code, "NO_PEER");

  const asyncAdmit = harness({ connection: { admit: async () => ({ peer: {} }) } });
  assert.equal((await call(asyncAdmit.route)).status, 503);
  const asyncLegacy = harness({ connection: { requestRejection: async () => 401 } });
  assert.equal((await call(asyncLegacy.route)).status, 503);
});

test("unsupported HTTP methods and unknown paths stay 404/405 JSON errors", async () => {
  const { route } = harness();
  const put = await call(route, { method: "PUT" });
  assert.equal(put.status, 405);
  assert.equal(put.json.error.code, "MAIL_METHOD_NOT_ALLOWED");

  const unknownGet = await call(route, { url: "/api/dsh-mail/other" });
  assert.equal(unknownGet.status, 404);
  assert.equal(unknownGet.json.error.code, "MAIL_NOT_FOUND");

  const unknownPost = await call(route, { method: "POST", url: "/api/dsh-mail/other", headers: mutationHeaders, body: { action: "open" } });
  assert.equal(unknownPost.status, 404);

  const oldSetup = await call(route, { method: "POST", url: "/api/dsh-mail/email/setup", headers: mutationHeaders, body: { confirm: true } });
  assert.equal(oldSetup.status, 404, "the old setup route is gone");
  assert.equal(oldSetup.json.error.code, "MAIL_NOT_FOUND");
});

test("GET state is a bounded read: query, fresh flag, no-store and nosniff", async () => {
  const { route, stateCalls } = harness();
  const response = await call(route, { url: GET_URL + "?q=%20%E9%A2%84%E7%AE%97%20&fresh=1" });
  assert.equal(response.status, 200);
  assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(response.json, stateStub());
  assert.equal(stateCalls[0].query, "预算");
  assert.equal(stateCalls[0].fresh, true);
  assert.ok(stateCalls[0].signal instanceof AbortSignal);

  const plain = harness();
  await call(plain.route);
  assert.equal(plain.stateCalls[0].fresh, false);
  assert.equal(plain.stateCalls[0].query, undefined);

  const long = "x".repeat(200);
  const truncated = harness();
  await call(truncated.route, { url: GET_URL + "?q=" + long });
  assert.equal(truncated.stateCalls[0].query.length, 80);
});

test("GET state failures become a 503 MAIL_STATE_FAILED without leaking the error", async () => {
  const { route } = harness({ state: async () => { throw new Error("database path /secret"); } });
  const response = await call(route);
  assert.equal(response.status, 503);
  assert.equal(response.json.error.code, "MAIL_STATE_FAILED");
  assert.equal(response.text.includes("secret"), false);
});

test("a write requires the request header, JSON content type and same-origin fetch site", async () => {
  const { route, actionCalls } = harness();
  const noHeader = await call(route, { method: "POST", url: ACTION_URL, headers: { "content-type": "application/json" }, body: { action: "open" } });
  assert.equal(noHeader.status, 403);
  assert.equal(noHeader.json.error.code, "MAIL_REQUEST_REJECTED");

  const wrongType = await call(route, { method: "POST", url: ACTION_URL, headers: { "x-dsh-mail-request": "1", "content-type": "text/plain" }, body: { action: "open" } });
  assert.equal(wrongType.status, 403);

  const crossSite = await call(route, { method: "POST", url: ACTION_URL, headers: { ...mutationHeaders, "sec-fetch-site": "cross-site" }, body: { action: "open" } });
  assert.equal(crossSite.status, 403);

  for (const site of ["same-origin", "none", ""]) {
    const okHeaders = { "x-dsh-mail-request": "1", "content-type": "application/json" };
    if (site !== "") okHeaders["sec-fetch-site"] = site;
    const result = await call(route, { method: "POST", url: ACTION_URL, headers: okHeaders, body: { action: "open" } });
    assert.equal(result.status, 200, site);
  }
  assert.equal(actionCalls.length, 3);
  assert.deepEqual(actionCalls[0], { action: "open", options: {} });
});

test("malformed JSON, non-object bodies and empty bodies are 400 MAIL_BODY_INVALID / MAIL_ACTION_INVALID", async () => {
  const { route } = harness();
  const broken = await call(route, { method: "POST", url: ACTION_URL, headers: mutationHeaders, body: "{not json" });
  assert.equal(broken.status, 400);
  assert.equal(broken.json.error.code, "MAIL_BODY_INVALID");

  const array = await call(route, { method: "POST", url: ACTION_URL, headers: mutationHeaders, body: "[1,2]" });
  assert.equal(array.status, 400);
  assert.equal(array.json.error.code, "MAIL_BODY_INVALID");

  const empty = await call(route, { method: "POST", url: ACTION_URL, headers: mutationHeaders, body: "" });
  assert.equal(empty.status, 400);
  assert.equal(empty.json.error.code, "MAIL_ACTION_INVALID");
});

test("oversized bodies are 413 both by declared and actual length", async () => {
  const { route } = harness({ maxBodyBytes: 64 });
  const declared = await call(route, {
    method: "POST", url: ACTION_URL, headers: { ...mutationHeaders, "content-length": "5000" }, body: { action: "open" },
  });
  assert.equal(declared.status, 413);
  assert.equal(declared.json.error.code, "MAIL_BODY_TOO_LARGE");

  const streamed = await call(route, {
    method: "POST", url: ACTION_URL, headers: mutationHeaders, chunks: ["x".repeat(40), "y".repeat(40)],
  });
  assert.equal(streamed.status, 413);
  assert.equal(streamed.json.error.code, "MAIL_BODY_TOO_LARGE");
});

test("the action whitelist rejects unknown actions, extra fields and malformed ids", async () => {
  const { route, actionCalls } = harness();
  const cases = [
    { action: "install" },
    { action: "open", cmd: "rm -rf /" },
    { action: "login", name: "x", email: "y" },
    { action: "review_draft" },
    { action: "review_draft", draft_id: "dr_ok", extra: 1 },
    { action: "review_draft", draft_id: "../../etc/passwd" },
    { action: "open_mail" },
    { action: "open_mail", message_id: "42", extra: true },
    { action: "open_mail", message_id: "042" },
    { action: "open_mail", message_id: 42 },
    { action: "open_mail", message_id: "1".repeat(19) },
  ];
  for (const body of cases) {
    const result = await call(route, { method: "POST", url: ACTION_URL, headers: mutationHeaders, body });
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.json.error.code, "MAIL_ACTION_INVALID", JSON.stringify(body));
  }
  assert.equal(actionCalls.length, 0, "no invalid body may reach performAction");
});

test("accepted fixed actions map to setup.performAction with only their whitelisted option", async () => {
  const { route, actionCalls } = harness();
  for (const body of [
    { action: "open" },
    { action: "login" },
    { action: "review_draft", draft_id: "dr_abc123" },
    { action: "open_mail", message_id: "42" },
  ]) {
    const result = await call(route, { method: "POST", url: ACTION_URL, headers: mutationHeaders, body });
    assert.equal(result.status, 200);
    assert.equal(result.json.action.state, "ready");
  }
  assert.deepEqual(actionCalls, [
    { action: "open", options: {} },
    { action: "login", options: {} },
    { action: "review_draft", options: { draft_id: "dr_abc123" } },
    { action: "open_mail", options: { message_id: "42" } },
  ]);
});

test("action results map to statuses: ready 200, app_required 409, busy 409, invalid id 400, failure 502", async () => {
  const results = [
    [{ state: "ready", code: "EMAIL_ACTION_READY", action: "open", via: "desktop-ipc" }, 200],
    [{ state: "app_required", code: "EMAIL_APP_NOT_INSTALLED" }, 409],
    [{ state: "error", code: "EMAIL_SETUP_BUSY" }, 409],
    [{ state: "error", code: "EMAIL_DRAFT_ID_INVALID" }, 400],
    [{ state: "error", code: "EMAIL_MESSAGE_ID_INVALID" }, 400],
    [{ state: "error", code: "EMAIL_DEEP_LINK_OPEN_FAILED" }, 502],
    [{ state: "error", code: "EMAIL_DEEP_LINK_UNAVAILABLE" }, 502],
    [{ state: "error", code: "EMAIL_ACTION_INVALID" }, 400],
  ];
  for (const [result, expected] of results) {
    const { route } = harness({ performAction: async () => result });
    const response = await call(route, { method: "POST", url: ACTION_URL, headers: mutationHeaders, body: { action: "open" } });
    assert.equal(response.status, expected, JSON.stringify(result));
    assert.deepEqual(response.json.action, result);
  }
});

test("performAction throwing or returning a non-object is a 502 MAIL_ACTION_FAILED", async () => {
  const throwing = harness({ performAction: async () => { throw new Error("socket path leaked"); } });
  const thrown = await call(throwing.route, { method: "POST", url: ACTION_URL, headers: mutationHeaders, body: { action: "open" } });
  assert.equal(thrown.status, 502);
  assert.equal(thrown.json.error.code, "MAIL_ACTION_FAILED");
  assert.equal(thrown.text.includes("leaked"), false);

  const nullResult = harness({ performAction: async () => null });
  const nulled = await call(nullResult.route, { method: "POST", url: ACTION_URL, headers: mutationHeaders, body: { action: "open" } });
  assert.equal(nulled.status, 502);
  assert.equal(nulled.json.error.code, "MAIL_ACTION_FAILED");
});

test("createEmailRoutes validates its setup service and body bound", () => {
  assert.throws(() => createEmailRoutes(), TypeError);
  assert.throws(() => createEmailRoutes({ setup: { state() {}, performAction() {} }, maxBodyBytes: 0 }), TypeError);
  assert.doesNotThrow(() => createEmailRoutes({ setup: { state() {}, performAction() {} } }));
});
