/**
 * Minimal desktop-ipc-v1 client for the dsh-mail host.
 *
 * The contract is contracts/desktop-ipc-v1.schema.json. Requests travel over the
 * existing native control socket (instance-lock.json v2 -> controlSocketPath and
 * controlToken) with POST /control/desktop-ipc and the same
 * x-coremail-control-token header as /control/attach-info.
 *
 * Every transport failure is a value, not an exception, so the caller can fall
 * back to the fixed zy-mail:// deep link. Nothing in this module reads mail,
 * credentials or the database.
 */
import http from "node:http";

export const DESKTOP_IPC_PROTOCOL = "desktop-ipc-v1";
export const DESKTOP_IPC_PROTOCOL_VERSION = "1.0";
export const DESKTOP_IPC_PATH = "/control/desktop-ipc";
export const DESKTOP_IPC_HEADER = "x-coremail-control-token";
export const DESKTOP_IPC_DEFAULT_TIMEOUT_MS = 1500;
export const DESKTOP_IPC_MAX_TIMEOUT_MS = 30_000;

export const DESKTOP_IPC_ACTIONS = Object.freeze([
  "negotiate", "status_query", "unread_overview", "sync_request",
  "login_request", "draft_open_review", "focus_window", "cancel",
]);
export const DESKTOP_IPC_CAPABILITIES = Object.freeze(DESKTOP_IPC_ACTIONS.filter((action) => action !== "negotiate"));
export const DESKTOP_IPC_ERROR_CODES = Object.freeze([
  "INVALID_REQUEST", "UNSUPPORTED_PROTOCOL_VERSION", "UNSUPPORTED_CAPABILITY",
  "ACTION_NOT_ALLOWED", "IDEMPOTENCY_KEY_REQUIRED", "IDEMPOTENCY_CONFLICT",
  "REQUEST_TIMEOUT", "REQUEST_CANCELLED", "DESKTOP_IPC_UNAVAILABLE",
  "DESKTOP_NOT_READY", "AUTH_REQUIRED", "INTERNAL_ERROR",
]);

const IDEMPOTENT_ACTIONS = new Set(["sync_request", "login_request", "draft_open_review", "focus_window", "cancel"]);
const DRAFT_ID = /^dr_[A-Za-z0-9_-]{1,120}$/u;
const REQUEST_ID = /^[A-Za-z0-9._-]{1,96}$/u;
let sequence = 0;

function token(prefix) {
  sequence += 1;
  return prefix + "-" + Date.now().toString(36) + "-" + sequence.toString(36);
}

function clampTimeout(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DESKTOP_IPC_DEFAULT_TIMEOUT_MS;
  return Math.max(100, Math.min(DESKTOP_IPC_MAX_TIMEOUT_MS, Math.trunc(number)));
}

/**
 * Build a schema-shaped request. Returns null for an unknown action, an unknown
 * principal kind or a target id that cannot be represented by the contract.
 */
export function buildDesktopIpcRequest({
  action,
  params,
  capabilities,
  timeoutMs = DESKTOP_IPC_DEFAULT_TIMEOUT_MS,
  idempotencyKey = null,
  requestId = null,
  principal = { kind: "dsh-mail" },
} = {}) {
  if (!DESKTOP_IPC_ACTIONS.includes(action)) return null;
  if (!principal || !["cli", "dsh-mail", "forge", "desktop-ui"].includes(principal.kind)) return null;
  if (principal.kind === "forge" && !["negotiate", "status_query", "unread_overview", "focus_window"].includes(action)) return null;
  const request = {
    schema_version: 1,
    protocol: DESKTOP_IPC_PROTOCOL,
    protocol_version: DESKTOP_IPC_PROTOCOL_VERSION,
    kind: "request",
    request_id: requestId !== null && REQUEST_ID.test(String(requestId)) ? String(requestId) : token("dshmail"),
    principal,
    action,
    timeout_ms: clampTimeout(timeoutMs),
  };
  if (IDEMPOTENT_ACTIONS.has(action)) {
    const key = idempotencyKey !== null && REQUEST_ID.test(String(idempotencyKey)) && String(idempotencyKey).length >= 8
      ? String(idempotencyKey)
      : token("dshmail-" + action);
    request.idempotency_key = key;
  }
  if (action === "draft_open_review") {
    const draftId = params?.draft_id;
    if (typeof draftId !== "string" || !DRAFT_ID.test(draftId)) return null;
    request.params = { draft_id: draftId };
  } else if (action === "cancel") {
    const target = params?.target_request_id;
    if (typeof target !== "string" || !REQUEST_ID.test(target)) return null;
    request.params = { target_request_id: target };
  } else if (params !== undefined && params !== null && Object.keys(params).length > 0) {
    // The contract forbids params on every other action.
    return null;
  }
  if (action === "negotiate") {
    const list = Array.isArray(capabilities) ? capabilities : DESKTOP_IPC_CAPABILITIES;
    request.capabilities = [...new Set(list.filter((item) => DESKTOP_IPC_CAPABILITIES.includes(item)))];
  }
  return request;
}

/** Check the response envelope fields this client relies on. */
export function validateDesktopIpcResponse(response, request) {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return { ok: false, code: "DESKTOP_IPC_PROTOCOL_INVALID" };
  }
  if (response.schema_version !== 1
    || response.protocol !== DESKTOP_IPC_PROTOCOL
    || response.protocol_version !== DESKTOP_IPC_PROTOCOL_VERSION
    || response.kind !== "response"
    || response.request_id !== request.request_id
    || response.action !== request.action
    || typeof response.ok !== "boolean") {
    return { ok: false, code: "DESKTOP_IPC_PROTOCOL_INVALID" };
  }
  if (response.ok) {
    if (response.error !== null || !response.result || typeof response.result !== "object" || Array.isArray(response.result)) {
      return { ok: false, code: "DESKTOP_IPC_PROTOCOL_INVALID" };
    }
    return { ok: true, response };
  }
  const error = response.error;
  if (response.result !== null || !error || typeof error !== "object"
    || !DESKTOP_IPC_ERROR_CODES.includes(error.code)
    || typeof error.message !== "string" || error.message === ""
    || typeof error.retryable !== "boolean") {
    return { ok: false, code: "DESKTOP_IPC_PROTOCOL_INVALID" };
  }
  return { ok: true, response };
}

/**
 * POST one request to the native control socket. `requestImpl` is injectable for
 * tests and mirrors http.request's (options, callback) signature.
 */
export function postDesktopIpcRequest({
  socketPath,
  controlToken,
  request,
  timeoutMs = request.timeout_ms,
  requestImpl = http.request,
} = {}) {
  return new Promise((resolve) => {
    if (!socketPath || typeof controlToken !== "string" || controlToken === "") {
      resolve({ ok: false, code: "DESKTOP_IPC_UNAVAILABLE" });
      return;
    }
    const payload = JSON.stringify(request);
    const headers = {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
      "accept": "application/json",
      [DESKTOP_IPC_HEADER]: controlToken,
    };
    let options;
    if (typeof socketPath === "string") {
      options = { socketPath, path: DESKTOP_IPC_PATH, method: "POST", headers };
    } else if (typeof socketPath === "object" && Number.isInteger(socketPath.port)) {
      options = { hostname: "127.0.0.1", port: socketPath.port, path: DESKTOP_IPC_PATH, method: "POST", headers: { ...headers, host: "127.0.0.1:" + socketPath.port } };
    } else {
      resolve({ ok: false, code: "DESKTOP_IPC_UNAVAILABLE" });
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = requestImpl(options, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk?.length ?? 0;
          if (size > 512 * 1024) {
            res.destroy?.();
            finish({ ok: false, code: "DESKTOP_IPC_PROTOCOL_INVALID" });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          if (res.statusCode !== 200) {
            finish({ ok: false, code: "DESKTOP_IPC_UNAVAILABLE", status: res.statusCode ?? 0 });
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            finish({ ok: false, code: "DESKTOP_IPC_PROTOCOL_INVALID" });
            return;
          }
          finish({ ok: true, response: parsed });
        });
        res.on("error", () => finish({ ok: false, code: "DESKTOP_IPC_UNAVAILABLE" }));
      });
    } catch {
      finish({ ok: false, code: "DESKTOP_IPC_UNAVAILABLE" });
      return;
    }
    try {
      req.setTimeout(timeoutMs, () => {
        req.destroy?.();
        finish({ ok: false, code: "DESKTOP_IPC_UNAVAILABLE", reason: "timeout" });
      });
      req.on("error", () => finish({ ok: false, code: "DESKTOP_IPC_UNAVAILABLE" }));
      req.end(payload);
    } catch {
      // A transport that throws synchronously (or while attaching handlers) is
      // still a value, so the caller can fall back to the deep link.
      finish({ ok: false, code: "DESKTOP_IPC_UNAVAILABLE" });
    }
  });
}

/**
 * A tiny capability-negotiating client. `negotiate()` is cached for the client's
 * lifetime; `invoke(action, ...)` checks the published capability before sending
 * and translates transport/contract failures into DESKTOP_IPC_* codes.
 */
export function createDesktopIpcClient({
  socketPath,
  controlToken,
  timeoutMs = DESKTOP_IPC_DEFAULT_TIMEOUT_MS,
  requestImpl = http.request,
} = {}) {
  let negotiated = null;
  let negotiating = null;

  async function send(request) {
    const result = await postDesktopIpcRequest({ socketPath, controlToken, request, timeoutMs: request.timeout_ms, requestImpl });
    if (!result.ok) return result;
    const checked = validateDesktopIpcResponse(result.response, request);
    if (!checked.ok) return checked;
    const response = checked.response;
    if (response.ok) return { ok: true, result: response.result };
    return {
      ok: false,
      code: response.error.code,
      message: response.error.message,
      retryable: response.error.retryable,
    };
  }

  async function negotiate() {
    if (negotiated !== null) return negotiated;
    if (negotiating !== null) return negotiating;
    negotiating = (async () => {
      const request = buildDesktopIpcRequest({ action: "negotiate", timeoutMs });
      const result = await send(request);
      if (!result.ok) return { ok: false, code: result.code };
      const value = result.result;
      const capabilities = Array.isArray(value?.capabilities) ? value.capabilities.filter((item) => DESKTOP_IPC_CAPABILITIES.includes(item)) : null;
      if (capabilities === null) return { ok: false, code: "DESKTOP_IPC_PROTOCOL_INVALID" };
      negotiated = { ok: true, capabilities, protocol_version: value.protocol_version, idempotency_window_ms: value.idempotency_window_ms };
      return negotiated;
    })().finally(() => { negotiating = null; });
    return negotiating;
  }

  async function invoke(action, { params, timeoutMs: callTimeout = timeoutMs } = {}) {
    if (!["focus_window", "login_request", "draft_open_review"].includes(action)) {
      return { ok: false, code: "DESKTOP_IPC_UNSUPPORTED_ACTION" };
    }
    const negotiatedResult = await negotiate();
    if (!negotiatedResult.ok) return negotiatedResult;
    if (!negotiatedResult.capabilities.includes(action)) {
      return { ok: false, code: "UNSUPPORTED_CAPABILITY" };
    }
    const request = buildDesktopIpcRequest({ action, params, timeoutMs: callTimeout });
    if (request === null) return { ok: false, code: "INVALID_REQUEST" };
    return send(request);
  }

  return { negotiate, invoke, socketPath };
}

/**
 * Build a client from the instance-lock channel record, or null when no lock
 * exists. Creation performs no I/O; the first negotiate does.
 */
export function desktopIpcClientFor(channel, options = {}) {
  if (!channel || typeof channel.socketPath !== "string" || typeof channel.controlToken !== "string" || channel.controlToken === "") {
    return null;
  }
  return createDesktopIpcClient({ ...options, socketPath: channel.socketPath, controlToken: channel.controlToken });
}
