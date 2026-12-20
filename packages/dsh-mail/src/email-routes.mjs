/**
 * The Host HTTP surface for the mail entry.
 *
 * These routes carry state and explicit setup actions only. They never accept
 * credentials or paths and never proxy mail or return CLI logs. The
 * connection rejection is deliberately the first step: an unauthenticated
 * request must not reach setup or learn whether a runtime exists.
 */
const GET_PATH = "/api/dsh-mail/email";
const SETUP_PATH = "/api/dsh-mail/email/setup";
const ACTION_PATH = "/api/dsh-mail/email/action";
const API_PREFIX = "/api/dsh-mail";

/** Fixed actions only: no commands, paths, URLs or free-form fields. */
const IDENTITY_KEYS = new Set(["action", "name", "email"]);
const LOGIN_KEYS = new Set(["action"]);
const SIMPLE_KEYS = new Set(["action"]);
const REVIEW_KEYS = new Set(["action", "draft_id"]);
const MAIL_KEYS = new Set(["action", "message_id"]);
const VIEW_KEYS = new Set(["action", "view"]);
const DRAFT_ID = /^dr_[A-Za-z0-9_-]{1,120}$/u;
const MESSAGE_ID = /^[1-9][0-9]{0,17}$/u;
const WORKBENCH_VIEWS = new Set(["today", "mail", "search", "compose", "mail-drafts", "actions", "knowledge-workbench"]);

const ERROR_MESSAGES = Object.freeze({
  MAIL_CONNECTION_UNAVAILABLE: "DSH connection is unavailable",
  MAIL_REQUEST_REJECTED: "request was rejected",
  MAIL_NOT_FOUND: "not found",
  MAIL_METHOD_NOT_ALLOWED: "method not allowed",
  MAIL_BODY_INVALID: "request body must be a JSON object",
  MAIL_BODY_TOO_LARGE: "request body is too large",
  MAIL_STATE_FAILED: "could not read the mail setup state",
  EMAIL_CONFIRM_REQUIRED: "explicit confirmation is required",
  EMAIL_SETUP_FAILED: "mail setup failed",
  MAIL_ACTION_INVALID: "unknown or malformed action",
  MAIL_ACTION_FAILED: "action failed",
});

function errorBody(code) {
  return { error: { code, message: ERROR_MESSAGES[code] ?? "request failed" } };
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.end(JSON.stringify(body));
}

function header(req, name) {
  const value = req?.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Run the Host's connection admission synchronously. A Promise is not an
 * authorization result; treat it as an unavailable connection and fail closed.
 *
 * DSH 0.3.0 replaced `requestRejection(request)` with `admit(request)`, which
 * returns a `PeerAdmission`: `{ rejection: 401 | 403 }` when denied, `{ peer }`
 * when admitted. Older Hosts expose only `requestRejection`, returning a status
 * number, a `{ status, code }` object, or null. Both contracts are accepted so a
 * profile keeps working on either side of the upgrade.
 */
function connectionRejection(req, getConnection) {
  let connection;
  try {
    connection = typeof getConnection === "function" ? getConnection() : null;
  } catch {
    return { status: 503, code: "MAIL_CONNECTION_UNAVAILABLE" };
  }
  const request = { headers: req?.headers ?? {} };
  const admits = typeof connection?.admit === "function";
  const rejects = typeof connection?.requestRejection === "function";
  if (!admits && !rejects) {
    return { status: 503, code: "MAIL_CONNECTION_UNAVAILABLE" };
  }
  let rejection;
  try {
    if (admits) {
      const admission = connection.admit(request);
      if (admission !== null && typeof admission === "object" && typeof admission.then === "function") {
        return { status: 503, code: "MAIL_CONNECTION_UNAVAILABLE" };
      }
      // `{ peer }` means admitted; only an explicit `rejection` denies the request.
      if (admission === null || typeof admission !== "object" || admission.rejection === undefined) {
        return null;
      }
      rejection = admission.rejection;
    } else {
      rejection = connection.requestRejection(request);
      if (rejection && typeof rejection.then === "function") {
        return { status: 503, code: "MAIL_CONNECTION_UNAVAILABLE" };
      }
      if (rejection === null || rejection === undefined) return null;
    }
  } catch {
    return { status: 503, code: "MAIL_CONNECTION_UNAVAILABLE" };
  }
  // Connection contracts this as 401 | 403, not an object. Keep accepting the
  // object shape as well so an older/newer carrier cannot silently downgrade a
  // 401 to 403.
  if (typeof rejection === "number") {
    return { status: rejection === 401 ? 401 : 403, code: "MAIL_REQUEST_REJECTED" };
  }
  const status = rejection?.status === 401 || rejection?.status === 403 ? rejection.status : 403;
  const code = typeof rejection?.code === "string" && rejection.code !== ""
    ? rejection.code
    : "MAIL_REQUEST_REJECTED";
  return { status, code };
}

function hasMutationHeader(req) {
  if (header(req, "x-dsh-mail-request") !== "1") return false;
  const contentType = String(header(req, "content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) return false;
  const site = header(req, "sec-fetch-site");
  return site === undefined || site === "" || site === "same-origin" || site === "none";
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    if (typeof req?.on !== "function") {
      reject({ status: 400, code: "MAIL_BODY_INVALID" });
      return;
    }
    const declared = Number(header(req, "content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject({ status: 413, code: "MAIL_BODY_TOO_LARGE" });
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (status, code) => {
      if (settled) return;
      settled = true;
      // Do not destroy the request before the response is written. Node would
      // close the socket first and the client would see an empty reply instead
      // of the structured 413. The route does not buffer the rest and closes
      // the connection after the response has flushed.
      reject({ status, code });
    };
    req.on("data", (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.length;
      if (size > maxBytes) {
        fail(413, "MAIL_BODY_TOO_LARGE");
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text === "") {
        resolve({});
        return;
      }
      try {
        const value = JSON.parse(text);
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          reject({ status: 400, code: "MAIL_BODY_INVALID" });
          return;
        }
        resolve(value);
      } catch {
        reject({ status: 400, code: "MAIL_BODY_INVALID" });
      }
    });
    req.on("error", () => fail(400, "MAIL_BODY_INVALID"));
  });
}

function setupStatus(result) {
  if (result?.state === "ready") return 200;
  if (result?.state === "app_required") return 409;
  if (["login_required", "onboard_required", "migration_required"].includes(result?.state)) return 409;
  if (result?.state === "error" && ["EMAIL_SETUP_BUSY", "EMAIL_UPGRADE_REQUIRED", "EMAIL_MIGRATION_UNVERIFIED", "EMAIL_STATE_UNKNOWN"].includes(result.code)) return 409;
  return 502;
}

function actionStatus(result) {
  if (["EMAIL_IDENTITY_INVALID", "EMAIL_DRAFT_ID_INVALID", "EMAIL_MESSAGE_ID_INVALID", "EMAIL_VIEW_INVALID"].includes(result?.code)) return 400;
  if (["EMAIL_RUNTIME_INVALID", "EMAIL_STATE_FAILED", "EMAIL_IDENTITY_ALREADY_CONFIGURED"].includes(result?.code)) return 409;
  return setupStatus(result);
}

/**
 * Returns `{action, options}`, or null when the document is not one fixed
 * action. Every accepted body is an exact key whitelist; ids are validated
 * with the same grammar the native deep-link parser enforces.
 */
function readAction(body) {
  const action = body?.action;
  if (action === "identity") {
    if (Object.keys(body).some((key) => !IDENTITY_KEYS.has(key))) return null;
    if (typeof body.name !== "string" || typeof body.email !== "string") return null;
    return { action, options: { name: body.name, email: body.email } };
  }
  if (action === "login" || action === "open") {
    if (Object.keys(body).some((key) => !LOGIN_KEYS.has(key))) return null;
    return { action, options: {} };
  }
  if (action === "review_draft") {
    if (Object.keys(body).some((key) => !REVIEW_KEYS.has(key))) return null;
    if (typeof body.draft_id !== "string" || !DRAFT_ID.test(body.draft_id)) return null;
    return { action, options: { draft_id: body.draft_id } };
  }
  if (action === "open_mail") {
    if (Object.keys(body).some((key) => !MAIL_KEYS.has(key))) return null;
    if (typeof body.message_id !== "string" || !MESSAGE_ID.test(body.message_id)) return null;
    return { action, options: { message_id: body.message_id } };
  }
  if (action === "open_view") {
    if (Object.keys(body).some((key) => !VIEW_KEYS.has(key))) return null;
    if (typeof body.view !== "string" || !WORKBENCH_VIEWS.has(body.view)) return null;
    return { action, options: { view: body.view } };
  }
  return null;
}

export function createEmailRoutes({ setup, getConnection, maxBodyBytes = 8192 } = {}) {
  if (!setup || typeof setup.state !== "function" || typeof setup.ensureWebui !== "function") {
    throw new TypeError("createEmailRoutes requires a setup service");
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new TypeError("maxBodyBytes must be a positive integer");
  }

  return async function route(req, res) {
    const rejected = connectionRejection(req, getConnection);
    if (rejected !== null) {
      sendJson(res, rejected.status, errorBody(rejected.code));
      return;
    }

    const url = new URL(String(req?.url ?? "/"), "http://127.0.0.1");
    const path = url.pathname;
    const method = String(req?.method ?? "GET").toUpperCase();

    if (method !== "GET" && method !== "POST") {
      sendJson(res, 405, errorBody("MAIL_METHOD_NOT_ALLOWED"));
      return;
    }
    if (method === "GET") {
      if (path !== GET_PATH) {
        sendJson(res, path.startsWith(API_PREFIX) ? 404 : 404, errorBody("MAIL_NOT_FOUND"));
        return;
      }
      try {
        const rawQuery = url.searchParams.get("q");
        const query = typeof rawQuery === "string" ? rawQuery.trim().slice(0, 80) : "";
        const state = await setup.state({
          signal: AbortSignal.timeout(25_000),
          fresh: url.searchParams.get("fresh") === "1",
          ...(query !== "" ? { query } : {}),
        });
        sendJson(res, 200, state);
      } catch {
        sendJson(res, 503, errorBody("MAIL_STATE_FAILED"));
      }
      return;
    }

    if (path !== SETUP_PATH && path !== ACTION_PATH) {
      sendJson(res, 404, errorBody("MAIL_NOT_FOUND"));
      return;
    }
    if (!hasMutationHeader(req)) {
      sendJson(res, 403, errorBody("MAIL_REQUEST_REJECTED"));
      return;
    }

    let body;
    try {
      body = await readJsonBody(req, maxBodyBytes);
    } catch (error) {
      if (error?.status === 413) {
        // The request body may still be arriving. Close only after the 413 has
        // flushed, so the client receives the structured error rather than a
        // reset connection.
        res.setHeader("connection", "close");
        sendJson(res, 413, errorBody(error?.code ?? "MAIL_BODY_TOO_LARGE"));
        res.once("finish", () => req.destroy?.());
        return;
      }
      sendJson(res, error?.status ?? 400, errorBody(error?.code ?? "MAIL_BODY_INVALID"));
      return;
    }
    if (path === ACTION_PATH) {
      const parsed = readAction(body);
      if (parsed === null) {
        sendJson(res, 400, errorBody("MAIL_ACTION_INVALID"));
        return;
      }
      let actionResultValue;
      try {
        // Deliberately no request/close signal: the native app login handoff
        // must be allowed to finish even if the panel is closed.
        if (typeof setup.performAction === "function") {
          actionResultValue = await setup.performAction(parsed.action, parsed.options);
        } else {
          const handler = parsed.action === "identity" ? setup.applyIdentity
            : parsed.action === "login" ? setup.startLogin : null;
          if (typeof handler !== "function") {
            sendJson(res, 502, errorBody("MAIL_ACTION_FAILED"));
            return;
          }
          actionResultValue = await handler(parsed.options);
        }
      } catch {
        sendJson(res, 502, errorBody("MAIL_ACTION_FAILED"));
        return;
      }
      if (actionResultValue === null || typeof actionResultValue !== "object") {
        sendJson(res, 502, errorBody("MAIL_ACTION_FAILED"));
        return;
      }
      sendJson(res, actionStatus(actionResultValue), { action: actionResultValue });
      return;
    }

    if (body.confirm !== true) {
      sendJson(res, 400, errorBody("EMAIL_CONFIRM_REQUIRED"));
      return;
    }

    let result;
    try {
      // Deliberately no `req`/`close` signal: an installation that has begun
      // must finish even if the browser tab goes away.
      result = await setup.ensureWebui({ confirmed: true });
    } catch {
      sendJson(res, 502, { setup: { state: "error", code: "EMAIL_SETUP_FAILED", message: ERROR_MESSAGES.EMAIL_SETUP_FAILED } });
      return;
    }
    if (result === null || typeof result !== "object") {
      sendJson(res, 502, { setup: { state: "error", code: "EMAIL_SETUP_FAILED", message: ERROR_MESSAGES.EMAIL_SETUP_FAILED } });
      return;
    }
    sendJson(res, setupStatus(result), { setup: result });
  };
}
