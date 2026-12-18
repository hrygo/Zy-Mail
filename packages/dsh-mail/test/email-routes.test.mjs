import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { createEmailRoutes } from "../src/email-routes.mjs";

function makeRequest({ method = "GET", url = null, headers = {}, body = null } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url ?? (method === "POST" ? "/api/dsh-mail/email/setup" : "/api/dsh-mail/email");
  req.headers = headers;
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  queueMicrotask(() => {
    if (body !== null) req.emit("data", Buffer.from(body));
    req.emit("end");
  });
  return req;
}

function makeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    once() {},
    end(value = "") { this.body += value; },
  };
}

async function invoke(route, request) {
  const response = makeResponse();
  await route(request, response);
  return { response, json: response.body === "" ? null : JSON.parse(response.body) };
}

function setupHarness({ state, ensure } = {}) {
  const calls = [];
  return {
    calls,
    setup: {
      async state(options) { calls.push(["state", options]); return state ?? { runtime: { state: "ready" }, next_action: { code: "SETUP" } }; },
      async ensureWebui(options) { calls.push(["ensure", options]); return ensure ?? { state: "ready", code: "EMAIL_READY", url: "http://127.0.0.1:12345/" }; },
    },
  };
}

function connection() {
  // DSH >= 0.3.0: admit() returns a PeerAdmission, { peer } when admitted.
  return { admit: () => ({ peer: {} }) };
}

/** DSH < 0.3.0 carrier, kept until the oldest supported Host drops it. */
function legacyConnection(rejection = null) {
  return { requestRejection: () => rejection };
}

const mutationHeaders = {
  "x-dsh-mail-request": "1",
  "content-type": "application/json",
  "sec-fetch-site": "same-origin",
};

test("GET email returns setup state", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response, json } = await invoke(route, makeRequest());
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(json.runtime.state, "ready");
  assert.deepEqual(calls[0][1].fresh, false);
});

test("GET email passes fresh=1 through", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: connection });
  await invoke(route, makeRequest({ url: "/api/dsh-mail/email?fresh=1" }));
  assert.equal(calls[0][1].fresh, true);
});

test("no connection fails closed with 503", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: () => undefined });
  const { response, json } = await invoke(route, makeRequest());
  assert.equal(response.statusCode, 503);
  assert.equal(json.error.code, "MAIL_CONNECTION_UNAVAILABLE");
  assert.equal(calls.length, 0);
});

test("a rejected connection keeps its 401 or 403 status", async () => {
  for (const status of [401, 403]) {
    const { setup } = setupHarness();
    const route = createEmailRoutes({ setup, getConnection: () => ({ requestRejection: () => status }) });
    const { response, json } = await invoke(route, makeRequest());
    assert.equal(response.statusCode, status);
    assert.equal(json.error.code, "MAIL_REQUEST_REJECTED");
  }
});

test("a connection rejection with the legacy object shape still preserves status and code", async () => {
  const { setup } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: () => ({ requestRejection: () => ({ status: 401, code: "UNAUTHENTICATED" }) }) });
  const { response, json } = await invoke(route, makeRequest());
  assert.equal(response.statusCode, 401);
  assert.equal(json.error.code, "UNAUTHENTICATED");
});

test("a DSH 0.3 admission rejects with 401 or 403 and keeps the status", async () => {
  for (const status of [401, 403]) {
    const { setup, calls } = setupHarness();
    const route = createEmailRoutes({ setup, getConnection: () => ({ admit: () => ({ rejection: status }) }) });
    const { response, json } = await invoke(route, makeRequest());
    assert.equal(response.statusCode, status);
    assert.equal(json.error.code, "MAIL_REQUEST_REJECTED");
    assert.equal(calls.length, 0);
  }
});

test("a DSH 0.3 admission rejects with a legacy object shape", async () => {
  const { setup } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: () => ({ admit: () => ({ rejection: { status: 403, code: "UNAUTHENTICATED" } }) }) });
  const { response, json } = await invoke(route, makeRequest());
  assert.equal(response.statusCode, 403);
  assert.equal(json.error.code, "UNAUTHENTICATED");
});

test("a DSH 0.3 admission that returns a Promise fails closed", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: () => ({ admit: async () => ({ peer: {} }) }) });
  const { response, json } = await invoke(route, makeRequest());
  assert.equal(response.statusCode, 503);
  assert.equal(json.error.code, "MAIL_CONNECTION_UNAVAILABLE");
  assert.equal(calls.length, 0);
});

test("a connection with neither contract fails closed with 503", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: () => ({}) });
  const { response, json } = await invoke(route, makeRequest());
  assert.equal(response.statusCode, 503);
  assert.equal(json.error.code, "MAIL_CONNECTION_UNAVAILABLE");
  assert.equal(calls.length, 0);
});

test("the legacy requestRejection contract still admits the request", async () => {
  const { setup } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: () => legacyConnection(null) });
  const { response } = await invoke(route, makeRequest());
  assert.equal(response.statusCode, 200);
});

test("POST setup requires the mutation header", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response, json } = await invoke(route, makeRequest({ method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  assert.equal(response.statusCode, 403);
  assert.equal(json.error.code, "MAIL_REQUEST_REJECTED");
  assert.equal(calls.length, 0);
});

test("POST setup rejects cross-origin requests", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response } = await invoke(route, makeRequest({
    method: "POST",
    headers: { ...mutationHeaders, "sec-fetch-site": "cross-site" },
    body: '{"confirm":true}',
  }));
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, 0);
});

test("POST setup requires confirm:true", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response, json } = await invoke(route, makeRequest({ method: "POST", headers: mutationHeaders, body: '{"confirm":false}' }));
  assert.equal(response.statusCode, 400);
  assert.equal(json.error.code, "EMAIL_CONFIRM_REQUIRED");
  assert.equal(calls.length, 0);
});

test("POST setup maps onboard and login results to 409", async () => {
  for (const [state, code] of [["onboard_required", "EMAIL_ONBOARD_REQUIRED"], ["login_required", "EMAIL_LOGIN_REQUIRED"]]) {
    const { setup } = setupHarness({ ensure: { state, code, message: "x", command: "zy-mail onboard" } });
    const route = createEmailRoutes({ setup, getConnection: connection });
    const { response, json } = await invoke(route, makeRequest({ method: "POST", headers: mutationHeaders, body: '{"confirm":true}' }));
    assert.equal(response.statusCode, 409);
    assert.equal(json.setup.code, code);
  }
});

test("POST setup maps ready and busy to 200 and 409", async () => {
  const ready = setupHarness({ ensure: { state: "ready", code: "EMAIL_READY", url: "http://127.0.0.1:12345/" } });
  const readyRoute = createEmailRoutes({ setup: ready.setup, getConnection: connection });
  const readyResult = await invoke(readyRoute, makeRequest({ method: "POST", headers: mutationHeaders, body: '{"confirm":true}' }));
  assert.equal(readyResult.response.statusCode, 200);
  assert.equal(readyResult.json.setup.state, "ready");

  const busy = setupHarness({ ensure: { state: "error", code: "EMAIL_SETUP_BUSY", message: "busy" } });
  const busyRoute = createEmailRoutes({ setup: busy.setup, getConnection: connection });
  const busyResult = await invoke(busyRoute, makeRequest({ method: "POST", headers: mutationHeaders, body: '{"confirm":true}' }));
  assert.equal(busyResult.response.statusCode, 409);
});

test("POST setup maps other errors to 502", async () => {
  const { setup } = setupHarness({ ensure: { state: "error", code: "EMAIL_PAYLOAD_FAILED", message: "failed" } });
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response } = await invoke(route, makeRequest({ method: "POST", headers: mutationHeaders, body: '{"confirm":true}' }));
  assert.equal(response.statusCode, 502);
});

test("invalid JSON and oversized bodies are rejected", async () => {
  const { setup } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: connection, maxBodyBytes: 16 });
  const invalid = await invoke(route, makeRequest({ method: "POST", headers: mutationHeaders, body: "{" }));
  assert.equal(invalid.response.statusCode, 400);
  assert.equal(invalid.json.error.code, "MAIL_BODY_INVALID");

  const oversized = await invoke(route, makeRequest({ method: "POST", headers: mutationHeaders, body: JSON.stringify({ confirm: true, padding: "x".repeat(40) }) }));
  assert.equal(oversized.response.statusCode, 413);
  assert.equal(oversized.response.headers.connection, "close");
  assert.equal(oversized.json.error.code, "MAIL_BODY_TOO_LARGE");
});

test("state failure is a 503 and other methods are 405", async () => {
  const failing = setupHarness();
  failing.setup.state = async () => { throw new Error("boom"); };
  const route = createEmailRoutes({ setup: failing.setup, getConnection: connection });
  const failed = await invoke(route, makeRequest());
  assert.equal(failed.response.statusCode, 503);
  assert.equal(failed.json.error.code, "MAIL_STATE_FAILED");

  const other = await invoke(route, makeRequest({ method: "PUT" }));
  assert.equal(other.response.statusCode, 405);
  assert.equal(other.json.error.code, "MAIL_METHOD_NOT_ALLOWED");
});

test("unknown API paths are 404 without touching setup", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response, json } = await invoke(route, makeRequest({ url: "/api/dsh-mail/other" }));
  assert.equal(response.statusCode, 404);
  assert.equal(json.error.code, "MAIL_NOT_FOUND");
  assert.equal(calls.length, 0);
});

test("setup requests do not bind cancellation to the request", async () => {
  let signal;
  const { setup } = setupHarness();
  setup.ensureWebui = async (options) => { signal = options.signal; return { state: "ready" }; };
  const route = createEmailRoutes({ setup, getConnection: connection });
  await invoke(route, makeRequest({ method: "POST", headers: mutationHeaders, body: '{"confirm":true}' }));
  assert.equal(signal, undefined);
});

test("GET email forwards search query parameter q to setup.state", async () => {
  const { setup, calls } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response } = await invoke(route, makeRequest({ url: `/api/dsh-mail/email?q=${encodeURIComponent("同业案例")}` }));
  assert.equal(response.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "state");
  assert.equal(calls[0][1].query, "同业案例");
});

const ACTION_URL = "/api/dsh-mail/email/action";
function actionRequest(body, headers = mutationHeaders) {
  return makeRequest({ method: "POST", url: ACTION_URL, headers, body: JSON.stringify(body) });
}

test("the identity action forwards only name and email to the setup service", async () => {
  const { setup, calls } = setupHarness();
  setup.applyIdentity = async (args) => {
    calls.push(["identity", args]);
    return { state: "ready", code: "EMAIL_IDENTITY_SAVED", message: "saved" };
  };
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response, json } = await invoke(route, actionRequest({ action: "identity", name: "张敏", email: "z@example.com" }));
  assert.equal(response.statusCode, 200);
  assert.equal(json.action.code, "EMAIL_IDENTITY_SAVED");
  assert.deepEqual(calls.find((call) => call[0] === "identity")[1], { name: "张敏", email: "z@example.com" });
});

test("the login action takes no parameters at all", async () => {
  const { setup, calls } = setupHarness();
  setup.startLogin = async (args) => {
    calls.push(["login", args]);
    return { state: "ready", code: "EMAIL_LOGIN_READY", message: "ready" };
  };
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response, json } = await invoke(route, actionRequest({ action: "login" }));
  assert.equal(response.statusCode, 200);
  assert.equal(json.action.code, "EMAIL_LOGIN_READY");
  assert.deepEqual(calls.find((call) => call[0] === "login")[1], {});
});

test("the action endpoint rejects unknown actions, missing fields and extra fields", async () => {
  const { setup } = setupHarness();
  setup.applyIdentity = async () => ({ state: "ready", code: "EMAIL_IDENTITY_SAVED" });
  const route = createEmailRoutes({ setup, getConnection: connection });
  const badBodies = [
    { action: "shell", command: "zy-mail login" },
    { action: "identity", name: "A" },
    { action: "identity", name: "A", email: "a@example.com", password: "secret" },
    { action: "login", url: "http://127.0.0.1:12345" },
    { action: "login", name: "A" },
    {},
  ];
  for (const body of badBodies) {
    const { response, json } = await invoke(route, actionRequest(body));
    assert.equal(response.statusCode, 400, JSON.stringify(body));
    assert.equal(json.error.code, "MAIL_ACTION_INVALID");
  }
});

test("the action endpoint keeps the connection and CSRF gates", async () => {
  const { setup } = setupHarness();
  setup.applyIdentity = async () => ({ state: "ready", code: "EMAIL_IDENTITY_SAVED" });
  const noConnection = createEmailRoutes({ setup, getConnection: () => undefined });
  const rejected = await invoke(noConnection, actionRequest({ action: "login" }));
  assert.equal(rejected.response.statusCode, 503);
  assert.equal(rejected.json.error.code, "MAIL_CONNECTION_UNAVAILABLE");

  const route = createEmailRoutes({ setup, getConnection: connection });
  const noHeader = await invoke(route, actionRequest({ action: "login" }, { "content-type": "application/json" }));
  assert.equal(noHeader.response.statusCode, 403);
  const wrongPath = await invoke(route, makeRequest({ method: "POST", url: "/api/dsh-mail/email/anything", headers: mutationHeaders, body: "{}" }));
  assert.equal(wrongPath.response.statusCode, 404);
});

test("an invalid identity action returns 400 from the setup service", async () => {
  const { setup } = setupHarness();
  setup.applyIdentity = async () => ({ state: "error", code: "EMAIL_IDENTITY_INVALID", message: "bad" });
  const route = createEmailRoutes({ setup, getConnection: connection });
  const { response, json } = await invoke(route, actionRequest({ action: "identity", name: "", email: "" }));
  assert.equal(response.statusCode, 400);
  assert.equal(json.action.code, "EMAIL_IDENTITY_INVALID");
});

test("a missing action handler fails closed and the setup path still needs confirm", async () => {
  const { setup } = setupHarness();
  const route = createEmailRoutes({ setup, getConnection: connection });
  const missing = await invoke(route, actionRequest({ action: "login" }));
  assert.equal(missing.response.statusCode, 502);
  assert.equal(missing.json.error.code, "MAIL_ACTION_FAILED");
  const noConfirm = await invoke(route, makeRequest({ method: "POST", headers: mutationHeaders, body: "{}" }));
  assert.equal(noConfirm.response.statusCode, 400);
  assert.equal(noConfirm.json.error.code, "EMAIL_CONFIRM_REQUIRED");
});
