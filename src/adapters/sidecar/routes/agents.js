import { constantTimeEqualToken } from "../../../auth/runtime-handshake.js";
import { WorkspaceError } from "../../../domain/errors.js";
import { newPublicId } from "../../../workspace/ids.js";
import { isLoopbackOriginForHost } from "../request-security.js";

const DESKTOP_COOKIE_NAME = "zymail_desktop_token";

const AGENTS_LIST_QUERY_KEYS = new Set(["refresh"]);
const CONNECT_BODY_KEYS = new Set(["setAsDefault", "customBinaryPath"]);
const EMPTY_KEYS = new Set();
const DEFAULT_BODY_KEYS = new Set(["providerId"]);

function readCookieValue(cookieHeader, name) {
  for (const part of String(cookieHeader ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

export function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype
    || proto === null
    || (proto && Object.getPrototypeOf(proto) === null);
}

export function invalidAgentRequest(message, details) {
  return new WorkspaceError("INVALID_AGENT_REQUEST", message, {
    status: 400,
    details,
    retryable: false,
  });
}

export function assertPlainObjectWithAllowedKeys(value, allowedKeys, label = "Request body") {
  if (!isPlainObject(value)) {
    throw invalidAgentRequest(`${label} must be a JSON object`);
  }
  const unknown = Reflect.ownKeys(value).filter((key) => typeof key !== "string" || !allowedKeys.has(key));
  if (unknown.length > 0) {
    throw invalidAgentRequest(`${label} contains unsupported field(s)`, {
      fields: unknown.map((k) => String(k)),
    });
  }
  return value;
}

export function assertQueryAllowedKeys(query, allowedKeys) {
  if (query === undefined || query === null) return {};
  if (!isPlainObject(query)) {
    throw invalidAgentRequest("Query parameters are invalid");
  }
  const unknown = Reflect.ownKeys(query).filter((key) => typeof key !== "string" || !allowedKeys.has(key));
  if (unknown.length > 0) {
    throw invalidAgentRequest("Query contains unsupported parameter(s)", {
      fields: unknown.map((k) => String(k)),
    });
  }
  return query;
}

export function assertEmptyQuery(query) {
  return assertQueryAllowedKeys(query, EMPTY_KEYS);
}

export function parseNonNegativeDecimalInt(raw, fieldName) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw invalidAgentRequest(`${fieldName} must be a non-negative integer`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw invalidAgentRequest(`${fieldName} must be a non-negative integer`);
  }
  return parsed;
}

export function parsePositiveDecimalInt(raw, fieldName, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) {
    throw invalidAgentRequest(`${fieldName} must be a positive integer`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw invalidAgentRequest(`${fieldName} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export function sendAgentError(reply, error) {
  let wsError;
  if (error instanceof WorkspaceError) {
    wsError = error;
  } else if (
    error?.validation
    || error?.code === "FST_ERR_VALIDATION"
    || error?.statusCode === 400
    || error?.statusCode === 415
    || String(error?.code || "").startsWith("FST_ERR_CTP_")
  ) {
    wsError = invalidAgentRequest(error?.message || "Invalid agent request");
  } else {
    wsError = new WorkspaceError("AGENT_INTERNAL_ERROR", "Agent runtime operation failed", {
      status: 500,
      retryable: true,
      cause: error,
    });
  }
  const requestId = newPublicId("req");
  return reply
    .code(wsError.status || 500)
    .header("Cache-Control", "no-store")
    .header("X-Request-Id", requestId)
    .send(wsError.toPublic(requestId));
}

export function sendAgentSuccess(reply, body, status = 200) {
  return reply.code(status).header("Cache-Control", "no-store").send(body);
}

export function normalizeEmptyBodyPreValidation(request, _reply, done) {
  if (request.body === undefined || request.body === "") {
    request.body = {};
  }
  done();
}

export function registerAgentPluginParsersAndErrors(app) {
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    if (typeof body === "string" && body.trim() === "") {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(body));
    } catch (err) {
      done(invalidAgentRequest("Invalid JSON request body"));
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (reply.sent || reply.raw?.headersSent) return;
    return sendAgentError(reply, error);
  });
}

/**
 * Dedicated route-level security guard for all 11 `/api/agents*` and
 * `/api/agent-runs*` endpoints (04 §5.2 #1, §5.4).
 *
 * Enforces desktop local token (when configured), local session cookie (when
 * `sessionService` is provided and request is not authorized via native
 * `x-coremail-local-token`), loopback Origin, non-cross-site `Sec-Fetch-Site`,
 * and `x-zymail-ui: 1` on `POST`/`PATCH` — even when `buildWebuiServer` runs
 * with default `strictHost = false`.
 */
export function createRequireAgentRouteSecurity({
  sessionService = null,
  localApiToken = null,
  expectedDesktopCookie = null,
} = {}) {
  return async function requireAgentRouteSecurity(request) {
    if (sessionService?.validateHost && !sessionService.validateHost(request.headers.host)?.ok) {
      throw new WorkspaceError("INVALID_HOST", "Request host is not an actual local listener", {
        status: 403,
        retryable: false,
      });
    }

    const providedLocalToken = request.headers["x-coremail-local-token"];
    const headerTokenValid = Boolean(localApiToken)
      && constantTimeEqualToken(providedLocalToken, localApiToken);

    if (localApiToken) {
      const providedDesktopCookie = readCookieValue(request.headers.cookie, DESKTOP_COOKIE_NAME);
      const cookieTokenValid = Boolean(expectedDesktopCookie)
        && constantTimeEqualToken(providedDesktopCookie, expectedDesktopCookie);
      if (!headerTokenValid && !cookieTokenValid) {
        throw new WorkspaceError("INVALID_LOCAL_TOKEN", "Missing or invalid local API token", {
          status: 403,
          retryable: false,
        });
      }
    }

    if (sessionService && !headerTokenValid) {
      const sessionResult = sessionService.authenticate(request);
      if (!sessionResult?.ok) {
        if (sessionResult?.code === "INVALID_HOST") {
          throw new WorkspaceError("INVALID_HOST", "Request host is not an actual local listener", {
            status: 403,
            retryable: false,
          });
        }
        throw new WorkspaceError("LOCAL_SESSION_REQUIRED", "A valid local session is required", {
          status: 401,
          retryable: false,
        });
      }
    }

    const origin = request.headers.origin;
    if (origin && !isLoopbackOriginForHost(origin, request.headers.host)) {
      throw new WorkspaceError("ORIGIN_FORBIDDEN", "Origin must match loopback host", {
        status: 403,
        retryable: false,
      });
    }

    const fetchSite = request.headers["sec-fetch-site"];
    if (typeof fetchSite === "string") {
      const normalizedFetchSite = fetchSite.trim().toLowerCase();
      if (normalizedFetchSite !== "same-origin" && normalizedFetchSite !== "none") {
        throw new WorkspaceError("ORIGIN_FORBIDDEN", "Cross-site requests are forbidden", {
          status: 403,
          retryable: false,
        });
      }
    }

    if (request.method === "POST" || request.method === "PATCH") {
      if (!headerTokenValid && request.headers["x-zymail-ui"] !== "1") {
        throw new WorkspaceError("ORIGIN_FORBIDDEN", "Mutation requests require x-zymail-ui: 1 header", {
          status: 403,
          retryable: false,
        });
      }
    }
  };
}

export async function agentsRoutes(app, {
  agentRuntimeManager,
  sessionService = null,
  localApiToken = null,
  expectedDesktopCookie = null,
} = {}) {
  if (!agentRuntimeManager) {
    throw new TypeError("agentsRoutes requires agentRuntimeManager");
  }

  registerAgentPluginParsersAndErrors(app);

  const requireAgentRouteSecurity = createRequireAgentRouteSecurity({
    sessionService,
    localApiToken,
    expectedDesktopCookie,
  });
  app.addHook("onRequest", requireAgentRouteSecurity);

  // 1. GET /api/agents
  app.get("/api/agents", async (request, reply) => {
    const query = assertQueryAllowedKeys(request.query, AGENTS_LIST_QUERY_KEYS);
    let refresh = false;
    if (Object.hasOwn(query, "refresh")) {
      if (query.refresh !== "0" && query.refresh !== "1") {
        throw invalidAgentRequest("refresh must be '0' or '1'");
      }
      refresh = query.refresh === "1";
    }
    const result = agentRuntimeManager.listProviders({ refresh });
    return sendAgentSuccess(reply, result, 200);
  });

  // 2. POST /api/agents/:providerId/connect
  app.post("/api/agents/:providerId/connect", {
    preValidation: normalizeEmptyBodyPreValidation,
  }, async (request, reply) => {
    assertEmptyQuery(request.query);
    const body = assertPlainObjectWithAllowedKeys(request.body, CONNECT_BODY_KEYS, "Connect request body");

    const options = {};
    if (Object.hasOwn(body, "setAsDefault")) {
      if (typeof body.setAsDefault !== "boolean") {
        throw invalidAgentRequest("setAsDefault must be a boolean");
      }
      options.setAsDefault = body.setAsDefault;
    }

    const hasCustomBinaryPath = Object.hasOwn(body, "customBinaryPath");
    options.hasCustomBinaryPath = hasCustomBinaryPath;
    if (hasCustomBinaryPath) {
      if (body.customBinaryPath !== null && typeof body.customBinaryPath !== "string") {
        throw invalidAgentRequest("customBinaryPath must be a string or null");
      }
      options.customBinaryPath = body.customBinaryPath;
    }

    const result = await agentRuntimeManager.connectProvider(request.params.providerId, options);
    return sendAgentSuccess(reply, result, 200);
  });

  // 3. POST /api/agents/:providerId/disconnect
  app.post("/api/agents/:providerId/disconnect", {
    preValidation: normalizeEmptyBodyPreValidation,
  }, async (request, reply) => {
    assertEmptyQuery(request.query);
    assertPlainObjectWithAllowedKeys(request.body, EMPTY_KEYS, "Disconnect request body");

    const result = await agentRuntimeManager.disconnectProvider(request.params.providerId);
    return sendAgentSuccess(reply, result, 200);
  });

  // 4. PATCH /api/agents/default
  app.patch("/api/agents/default", async (request, reply) => {
    assertEmptyQuery(request.query);
    const body = assertPlainObjectWithAllowedKeys(request.body, DEFAULT_BODY_KEYS, "Default provider body");
    if (typeof body.providerId !== "string" || body.providerId.trim().length === 0) {
      throw invalidAgentRequest("providerId must be a non-empty string");
    }

    const result = agentRuntimeManager.setDefaultProvider(body.providerId);
    return sendAgentSuccess(reply, result, 200);
  });
}
