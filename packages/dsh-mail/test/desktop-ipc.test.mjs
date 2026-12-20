/**
 * desktop-ipc-v1 host client: schema-shaped requests, response validation,
 * bounded socket transport and capability-negotiated invocation.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  DESKTOP_IPC_ACTIONS,
  DESKTOP_IPC_CAPABILITIES,
  DESKTOP_IPC_DEFAULT_TIMEOUT_MS,
  DESKTOP_IPC_ERROR_CODES,
  DESKTOP_IPC_HEADER,
  DESKTOP_IPC_MAX_TIMEOUT_MS,
  DESKTOP_IPC_PATH,
  DESKTOP_IPC_PROTOCOL,
  DESKTOP_IPC_PROTOCOL_VERSION,
  buildDesktopIpcRequest,
  createDesktopIpcClient,
  desktopIpcClientFor,
  postDesktopIpcRequest,
  validateDesktopIpcResponse,
} from "../src/desktop-ipc.mjs";
import { validateContract } from "../../../src/contracts/index.js";

const ALL = ["focus_window", "login_request", "draft_open_review"];

function contractValid(request) {
  const result = validateContract("desktop-ipc-v1", request);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
}

function echoResponse(request, { result = {}, ok = true, error = null, ...overrides } = {}) {
  return {
    schema_version: 1,
    protocol: DESKTOP_IPC_PROTOCOL,
    protocol_version: DESKTOP_IPC_PROTOCOL_VERSION,
    kind: "response",
    request_id: request.request_id,
    action: request.action,
    ok,
    result: ok ? result : null,
    error: ok ? null : error,
    ...overrides,
  };
}

function transport(plan) {
  const calls = [];
  const requestImpl = (options, callback) => {
    const req = new EventEmitter();
    const call = { options, payload: null };
    calls.push(call);
    req.setTimeout = (ms, onTimeout) => { call.timeoutMs = ms; call.onTimeout = onTimeout; };
    req.destroy = () => { call.destroyed = true; };
    req.end = (payload) => {
      call.payload = payload;
      const answer = typeof plan === "function" ? plan(JSON.parse(payload), call) : plan;
      if (answer === "timeout") { call.onTimeout?.(); return; }
      if (answer === "error") { setImmediate(() => req.emit("error", new Error("socket error"))); return; }
      if (answer === "throw") throw new Error("sync transport failure");
      setImmediate(() => {
        const res = new EventEmitter();
        res.statusCode = answer.status ?? 200;
        res.destroy = () => { call.responseDestroyed = true; };
        callback(res);
        if (answer.chunks !== undefined) {
          for (const chunk of answer.chunks) res.emit("data", Buffer.from(chunk));
        } else if (answer.body !== undefined) {
          res.emit("data", Buffer.from(answer.body));
        }
        res.emit("end");
      });
    };
    return req;
  };
  return { calls, requestImpl };
}

// ---------- constants ----------

test("the protocol constants match the desktop-ipc-v1 contract vocabulary", () => {
  assert.equal(DESKTOP_IPC_PROTOCOL, "desktop-ipc-v1");
  assert.equal(DESKTOP_IPC_PROTOCOL_VERSION, "1.0");
  assert.equal(DESKTOP_IPC_PATH, "/control/desktop-ipc");
  assert.equal(DESKTOP_IPC_HEADER, "x-coremail-control-token");
  assert.equal(DESKTOP_IPC_DEFAULT_TIMEOUT_MS, 1500);
  assert.equal(DESKTOP_IPC_MAX_TIMEOUT_MS, 30_000);
  assert.deepEqual([...DESKTOP_IPC_ACTIONS], [
    "negotiate", "status_query", "unread_overview", "sync_request",
    "login_request", "draft_open_review", "focus_window", "cancel",
  ]);
  assert.deepEqual(DESKTOP_IPC_CAPABILITIES, DESKTOP_IPC_ACTIONS.filter((a) => a !== "negotiate"));
  assert.ok(DESKTOP_IPC_ERROR_CODES.includes("UNSUPPORTED_CAPABILITY"));
  assert.ok(DESKTOP_IPC_ERROR_CODES.includes("DESKTOP_IPC_UNAVAILABLE"));
});

// ---------- buildDesktopIpcRequest ----------

test("every action builds a schema-valid request and only idempotent actions carry a key", () => {
  const requests = [
    buildDesktopIpcRequest({ action: "negotiate" }),
    buildDesktopIpcRequest({ action: "status_query" }),
    buildDesktopIpcRequest({ action: "unread_overview" }),
    buildDesktopIpcRequest({ action: "sync_request" }),
    buildDesktopIpcRequest({ action: "login_request" }),
    buildDesktopIpcRequest({ action: "draft_open_review", params: { draft_id: "dr_abc" } }),
    buildDesktopIpcRequest({ action: "focus_window" }),
    buildDesktopIpcRequest({ action: "cancel", params: { target_request_id: "req_1" } }),
  ];
  for (const request of requests) {
    assert.ok(request);
    assert.equal(request.schema_version, 1);
    assert.equal(request.protocol, DESKTOP_IPC_PROTOCOL);
    assert.equal(request.protocol_version, DESKTOP_IPC_PROTOCOL_VERSION);
    assert.equal(request.kind, "request");
    assert.equal(request.principal.kind, "dsh-mail");
    assert.equal(request.timeout_ms, DESKTOP_IPC_DEFAULT_TIMEOUT_MS);
    contractValid(request);
  }
  const idempotent = new Set(["sync_request", "login_request", "draft_open_review", "focus_window", "cancel"]);
  for (const request of requests) {
    assert.equal(typeof request.idempotency_key === "string", idempotent.has(request.action), request.action);
    if (request.idempotency_key) assert.ok(request.idempotency_key.length >= 8);
  }
  assert.deepEqual(requests[0].capabilities, [...DESKTOP_IPC_CAPABILITIES]);
  assert.deepEqual(requests[5].params, { draft_id: "dr_abc" });
  assert.deepEqual(requests[7].params, { target_request_id: "req_1" });
});

test("negotiate capabilities are filtered against the contract list and default when absent", () => {
  const filtered = buildDesktopIpcRequest({ action: "negotiate", capabilities: ["focus_window", "nope", "status_query", "focus_window"] });
  assert.deepEqual(filtered.capabilities, ["focus_window", "status_query"]);
  contractValid(filtered);

  const defaults = buildDesktopIpcRequest({ action: "negotiate", capabilities: "all" });
  assert.deepEqual(defaults.capabilities, [...DESKTOP_IPC_CAPABILITIES]);
  assert.ok(buildDesktopIpcRequest({ action: "negotiate", capabilities: [] }).capabilities.length === 0);
});

test("request ids and idempotency keys are validated or freshly generated", () => {
  const supplied = buildDesktopIpcRequest({ action: "focus_window", requestId: "req-0001", idempotencyKey: "idem-0001" });
  assert.equal(supplied.request_id, "req-0001");
  assert.equal(supplied.idempotency_key, "idem-0001");

  const invalid = buildDesktopIpcRequest({ action: "focus_window", requestId: "bad id!", idempotencyKey: "short" });
  assert.notEqual(invalid.request_id, "bad id!");
  assert.match(invalid.request_id, /^dshmail-/u);
  assert.notEqual(invalid.idempotency_key, "short");
  assert.ok(invalid.idempotency_key.length >= 8);
  contractValid(invalid);
});

test("timeout is clamped into the contract range and unknown actions or principals return null", () => {
  assert.equal(buildDesktopIpcRequest({ action: "status_query", timeoutMs: 50 }).timeout_ms, 100);
  assert.equal(buildDesktopIpcRequest({ action: "status_query", timeoutMs: 999999 }).timeout_ms, 30000);
  assert.equal(buildDesktopIpcRequest({ action: "status_query", timeoutMs: "not-a-number" }).timeout_ms, 1500);
  assert.equal(buildDesktopIpcRequest({ action: "status_query", timeoutMs: 200 }).timeout_ms, 200);

  assert.equal(buildDesktopIpcRequest({ action: "send_mail" }), null);
  assert.equal(buildDesktopIpcRequest({ action: "negotiate", principal: { kind: "root" } }), null);
  assert.equal(buildDesktopIpcRequest({ action: "negotiate", principal: null }), null);
  assert.equal(buildDesktopIpcRequest(), null);
});

test("the forge principal is limited to the four read/navigation actions", () => {
  for (const action of ["negotiate", "status_query", "unread_overview", "focus_window"]) {
    const request = buildDesktopIpcRequest({ action, principal: { kind: "forge" } });
    assert.ok(request, action);
    contractValid(request);
  }
  for (const action of ["sync_request", "login_request", "draft_open_review", "cancel"]) {
    assert.equal(buildDesktopIpcRequest({ action, principal: { kind: "forge" } }), null, action);
  }
  for (const kind of ["cli", "desktop-ui"]) {
    assert.ok(buildDesktopIpcRequest({ action: "login_request", principal: { kind } }));
  }
});

test("action-specific params are enforced; unexpected params are refused", () => {
  assert.equal(buildDesktopIpcRequest({ action: "draft_open_review" }), null);
  assert.equal(buildDesktopIpcRequest({ action: "draft_open_review", params: { draft_id: "bad id" } }), null);
  assert.equal(buildDesktopIpcRequest({ action: "cancel" }), null);
  assert.equal(buildDesktopIpcRequest({ action: "cancel", params: { target_request_id: "bad id" } }), null);
  assert.equal(buildDesktopIpcRequest({ action: "focus_window", params: { anything: 1 } }), null);
  const emptyParams = buildDesktopIpcRequest({ action: "status_query", params: {} });
  assert.ok(emptyParams);
  assert.equal(emptyParams.params, undefined);
  contractValid(emptyParams);
});

// ---------- validateDesktopIpcResponse ----------

test("a well-formed success or error response is accepted", () => {
  const request = buildDesktopIpcRequest({ action: "focus_window" });
  const success = validateDesktopIpcResponse(echoResponse(request, { result: { focused: true } }), request);
  assert.equal(success.ok, true);
  assert.equal(success.response.ok, true);

  const failure = validateDesktopIpcResponse(echoResponse(request, { ok: false, error: { code: "DESKTOP_NOT_READY", message: "still starting", retryable: true } }), request);
  assert.equal(failure.ok, true);
  assert.equal(failure.response.error.code, "DESKTOP_NOT_READY");
});

test("response validation rejects mismatched envelopes, bad success payloads and bad errors", () => {
  const request = buildDesktopIpcRequest({ action: "focus_window" });
  const good = echoResponse(request, { result: { focused: true } });
  const bad = [
    null,
    "text",
    [],
    { ...good, schema_version: 2 },
    { ...good, protocol: "other" },
    { ...good, protocol_version: "2.0" },
    { ...good, kind: "request" },
    { ...good, request_id: "req-other" },
    { ...good, action: "login_request" },
    { ...good, ok: "yes" },
    { ...good, error: { code: "INTERNAL_ERROR", message: "x", retryable: false } },
    { ...good, result: null },
    { ...good, result: [] },
    { ...good, ok: false, error: null, result: null },
    { ...good, ok: false, result: { focused: true }, error: { code: "INTERNAL_ERROR", message: "x", retryable: false } },
    { ...good, ok: false, result: null, error: { code: "NOT_A_CODE", message: "x", retryable: false } },
    { ...good, ok: false, result: null, error: { code: "INTERNAL_ERROR", message: "", retryable: false } },
    { ...good, ok: false, result: null, error: { code: "INTERNAL_ERROR", message: "x" } },
  ];
  for (const response of bad) {
    const result = validateDesktopIpcResponse(response, request);
    assert.equal(result.ok, false, JSON.stringify(response));
    assert.equal(result.code, "DESKTOP_IPC_PROTOCOL_INVALID");
  }
});

// ---------- postDesktopIpcRequest ----------

test("postDesktopIpcRequest sends a POST to the control socket with the control token", async () => {
  const request = buildDesktopIpcRequest({ action: "focus_window" });
  const fake = transport({ body: JSON.stringify(echoResponse(request, { result: { focused: true } })) });
  const result = await postDesktopIpcRequest({ socketPath: "/tmp/control.sock", controlToken: "token-1", request, requestImpl: fake.requestImpl });
  assert.equal(result.ok, true);
  assert.equal(result.response.ok, true);
  assert.equal(fake.calls.length, 1);
  const call = fake.calls[0];
  assert.equal(call.options.socketPath, "/tmp/control.sock");
  assert.equal(call.options.path, "/control/desktop-ipc");
  assert.equal(call.options.method, "POST");
  assert.equal(call.options.headers[DESKTOP_IPC_HEADER], "token-1");
  assert.equal(call.options.headers["content-type"], "application/json");
  assert.equal(call.options.headers["content-length"], String(Buffer.byteLength(call.payload)));
  assert.deepEqual(JSON.parse(call.payload), request);
  assert.equal(call.timeoutMs, request.timeout_ms);
});

test("postDesktopIpcRequest also speaks a loopback TCP port object", async () => {
  const request = buildDesktopIpcRequest({ action: "status_query" });
  const fake = transport({ body: JSON.stringify(echoResponse(request, { result: { ready: true } })) });
  const result = await postDesktopIpcRequest({ socketPath: { port: 5555 }, controlToken: "t", request, requestImpl: fake.requestImpl });
  assert.equal(result.ok, true);
  assert.equal(fake.calls[0].options.hostname, "127.0.0.1");
  assert.equal(fake.calls[0].options.port, 5555);
  assert.equal(fake.calls[0].options.headers.host, "127.0.0.1:5555");
});

test("missing connection details fail closed with DESKTOP_IPC_UNAVAILABLE", async () => {
  const request = buildDesktopIpcRequest({ action: "status_query" });
  for (const options of [
    { socketPath: "", controlToken: "t" },
    { socketPath: "/tmp/s", controlToken: "" },
    { socketPath: null, controlToken: "t" },
    { socketPath: { port: "5555" }, controlToken: "t" },
  ]) {
    const result = await postDesktopIpcRequest({ ...options, request, requestImpl: transport({}).requestImpl });
    assert.equal(result.ok, false);
    assert.equal(result.code, "DESKTOP_IPC_UNAVAILABLE");
  }
});

test("transport failures, timeouts and non-200 answers become DESKTOP_IPC_UNAVAILABLE values", async () => {
  const request = buildDesktopIpcRequest({ action: "status_query" });

  const error = await postDesktopIpcRequest({ socketPath: "/tmp/s", controlToken: "t", request, requestImpl: transport("error").requestImpl });
  assert.deepEqual(error, { ok: false, code: "DESKTOP_IPC_UNAVAILABLE" });

  const thrown = await postDesktopIpcRequest({ socketPath: "/tmp/s", controlToken: "t", request, requestImpl: transport("throw").requestImpl });
  assert.equal(thrown.code, "DESKTOP_IPC_UNAVAILABLE");

  const timeoutFake = transport("timeout");
  const timed = await postDesktopIpcRequest({ socketPath: "/tmp/s", controlToken: "t", request, requestImpl: timeoutFake.requestImpl });
  assert.equal(timed.code, "DESKTOP_IPC_UNAVAILABLE");
  assert.equal(timed.reason, "timeout");
  assert.equal(timeoutFake.calls[0].destroyed, true);

  const status = await postDesktopIpcRequest({ socketPath: "/tmp/s", controlToken: "t", request, requestImpl: transport({ status: 503, body: "" }).requestImpl });
  assert.equal(status.code, "DESKTOP_IPC_UNAVAILABLE");
  assert.equal(status.status, 503);
});

test("invalid JSON and oversized responses are protocol-invalid, not crashes", async () => {
  const request = buildDesktopIpcRequest({ action: "status_query" });
  const invalid = await postDesktopIpcRequest({ socketPath: "/tmp/s", controlToken: "t", request, requestImpl: transport({ body: "{broken" }).requestImpl });
  assert.equal(invalid.code, "DESKTOP_IPC_PROTOCOL_INVALID");

  const oversized = await postDesktopIpcRequest({
    socketPath: "/tmp/s", controlToken: "t", request,
    requestImpl: transport({ chunks: ["x".repeat(512 * 1024), "y"] }).requestImpl,
  });
  assert.equal(oversized.code, "DESKTOP_IPC_PROTOCOL_INVALID");
});

// ---------- createDesktopIpcClient ----------

function negotiatingTransport({ capabilities = ALL, results = {}, negotiateError = null } = {}) {
  return transport((request) => {
    if (request.action === "negotiate") {
      if (negotiateError) return { body: JSON.stringify(echoResponse(request, { ok: false, error: negotiateError })) };
      return { body: JSON.stringify(echoResponse(request, { result: { protocol_version: "1.0", capabilities, idempotency_window_ms: 600000 } })) };
    }
    const value = typeof results === "function" ? results(request) : results[request.action];
    if (value !== undefined) return { body: JSON.stringify(echoResponse(request, value)) };
    return { body: JSON.stringify(echoResponse(request, { result: { ok: true } })) };
  });
}

test("the client negotiates once and then invokes a supported action with matching response", async () => {
  const fake = negotiatingTransport();
  const client = createDesktopIpcClient({ socketPath: "/tmp/s", controlToken: "t", requestImpl: fake.requestImpl });
  const result = await client.invoke("focus_window");
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { ok: true });

  assert.equal(fake.calls.length, 2);
  assert.equal(JSON.parse(fake.calls[0].payload).action, "negotiate");
  const second = JSON.parse(fake.calls[1].payload);
  assert.equal(second.action, "focus_window");
  assert.ok(second.idempotency_key);

  await client.invoke("login_request");
  assert.equal(fake.calls.length, 3, "negotiate is cached for the client lifetime");
  assert.equal(JSON.parse(fake.calls[2].payload).action, "login_request");
});

test("capability negotiation gates each action before sending it", async () => {
  const fake = negotiatingTransport({ capabilities: ["focus_window"] });
  const client = createDesktopIpcClient({ socketPath: "/tmp/s", controlToken: "t", requestImpl: fake.requestImpl });
  const denied = await client.invoke("login_request");
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "UNSUPPORTED_CAPABILITY");
  assert.equal(fake.calls.length, 1, "only negotiate was sent");
});

test("concurrent invocations share one negotiate request", async () => {
  const fake = negotiatingTransport();
  const client = createDesktopIpcClient({ socketPath: "/tmp/s", controlToken: "t", requestImpl: fake.requestImpl });
  const [a, b] = await Promise.all([client.invoke("focus_window"), client.invoke("login_request")]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(fake.calls.length, 3);
  assert.equal(fake.calls.filter((call) => JSON.parse(call.payload).action === "negotiate").length, 1);
});

test("the client refuses actions outside its three-action surface", async () => {
  const fake = negotiatingTransport();
  const client = createDesktopIpcClient({ socketPath: "/tmp/s", controlToken: "t", requestImpl: fake.requestImpl });
  for (const action of ["status_query", "unread_overview", "sync_request", "cancel", "negotiate"]) {
    const result = await client.invoke(action);
    assert.equal(result.ok, false);
    assert.equal(result.code, "DESKTOP_IPC_UNSUPPORTED_ACTION");
  }
  assert.equal(fake.calls.length, 0);
});

test("protocol errors and error envelopes are returned as values with their codes", async () => {
  const errorFake = negotiatingTransport({
    results: { focus_window: { ok: false, error: { code: "DESKTOP_NOT_READY", message: "app starting", retryable: true } } },
  });
  const client = createDesktopIpcClient({ socketPath: "/tmp/s", controlToken: "t", requestImpl: errorFake.requestImpl });
  const error = await client.invoke("focus_window");
  assert.deepEqual(error, { ok: false, code: "DESKTOP_NOT_READY", message: "app starting", retryable: true });

  const mismatchFake = transport((request) => ({
    body: JSON.stringify(echoResponse(request, { result: {}, request_id: "wrong-id" })),
  }));
  const mismatch = createDesktopIpcClient({ socketPath: "/tmp/s", controlToken: "t", requestImpl: mismatchFake.requestImpl });
  assert.equal((await mismatch.invoke("focus_window")).code, "DESKTOP_IPC_PROTOCOL_INVALID");

  const badNegotiate = transport((request) => ({ body: JSON.stringify(echoResponse(request, { result: { capabilities: "all" } })) }));
  const malformed = createDesktopIpcClient({ socketPath: "/tmp/s", controlToken: "t", requestImpl: badNegotiate.requestImpl });
  assert.equal((await malformed.invoke("focus_window")).code, "DESKTOP_IPC_PROTOCOL_INVALID");

  const failed = createDesktopIpcClient({
    socketPath: "/tmp/s", controlToken: "t",
    requestImpl: negotiatingTransport({ negotiateError: { code: "DESKTOP_IPC_UNAVAILABLE", message: "no app", retryable: true } }).requestImpl,
  });
  const negotiated = await failed.invoke("focus_window");
  assert.equal(negotiated.ok, false);
  assert.equal(negotiated.code, "DESKTOP_IPC_UNAVAILABLE");
});

test("an invalid draft id after negotiation is INVALID_REQUEST without an action call", async () => {
  const fake = negotiatingTransport();
  const client = createDesktopIpcClient({ socketPath: "/tmp/s", controlToken: "t", requestImpl: fake.requestImpl });
  const result = await client.invoke("draft_open_review", { params: { draft_id: "bad id" } });
  assert.equal(result.ok, false);
  assert.equal(result.code, "INVALID_REQUEST");
  assert.equal(fake.calls.filter((call) => JSON.parse(call.payload).action === "draft_open_review").length, 0);
});

test("desktopIpcClientFor only builds a client from a complete channel record", () => {
  assert.equal(desktopIpcClientFor(null), null);
  assert.equal(desktopIpcClientFor({}), null);
  assert.equal(desktopIpcClientFor({ socketPath: "/tmp/s" }), null);
  assert.equal(desktopIpcClientFor({ socketPath: "/tmp/s", controlToken: "" }), null);
  assert.equal(desktopIpcClientFor({ controlToken: "t" }), null);

  const client = desktopIpcClientFor({ socketPath: "/tmp/s", controlToken: "t" }, { timeoutMs: 500 });
  assert.equal(typeof client.negotiate, "function");
  assert.equal(typeof client.invoke, "function");
  assert.equal(client.socketPath, "/tmp/s");
});
