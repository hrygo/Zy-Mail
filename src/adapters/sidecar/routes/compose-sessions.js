import { newPublicId } from "../../../workspace/ids.js";
import { WorkspaceError } from "../../../workspace/errors.js";

const LIST_FIELDS = new Set(["status", "limit", "source_email_id"]);
const CREATE_FIELDS = new Set(["request_id", "to", "cc", "bcc", "subject", "html_body", "mode", "reply_scope", "source_email_id"]);
const UPDATE_FIELDS = new Set(["request_id", "expected_version", "to", "cc", "bcc", "subject", "html_body"]);
const ACTION_FIELDS = new Set(["request_id", "expected_version"]);
const SEND_FIELDS = new Set(["request_id", "expected_version", "force"]);
const VERIFY_FIELDS = new Set();
const SAFE_STATUS = new Set(["editing", "sending", "sent_verified", "sent_unverified", "failed", "discarded"]);

function routeError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function sendError(reply, error) {
  const value = error instanceof WorkspaceError
    ? error
    : routeError("COMPOSE_INTERNAL_ERROR", "Compose operation failed", 500, undefined, true);
  const requestId = newPublicId("req");
  return reply
    .code(value.status || 500)
    .header("Cache-Control", "no-store")
    .header("X-Request-Id", requestId)
    .send(value.toPublic(requestId));
}

function sendSuccess(reply, body, status = 200) {
  return reply.code(status).header("Cache-Control", "no-store").send(body);
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype
    || prototype === null
    || (prototype && Object.getPrototypeOf(prototype) === null);
}

function parseBody(value, allowed) {
  if (!isPlainObject(value)) throw routeError("COMPOSE_INPUT_INVALID", "Compose request body is invalid");
  const fields = Reflect.ownKeys(value);
  const unknown = fields.filter((field) => typeof field !== "string" || !allowed.has(field));
  if (unknown.length > 0) throw routeError("COMPOSE_INPUT_INVALID", "Compose request contains unsupported fields", 400, { fields: unknown });
  return value;
}

function assertNoQuery(query) {
  if (!isPlainObject(query) || Object.keys(query).length > 0) throw routeError("COMPOSE_QUERY_INVALID", "Compose query is invalid");
}

function parseListQuery(query) {
  if (!isPlainObject(query)) throw routeError("COMPOSE_QUERY_INVALID", "Compose query is invalid");
  const unknown = Object.keys(query).filter((field) => !LIST_FIELDS.has(field));
  if (unknown.length > 0) throw routeError("COMPOSE_QUERY_INVALID", "Compose query contains unsupported fields", 400, { fields: unknown });
  const status = query.status
    ? String(query.status).split(",").map((value) => value.trim()).filter(Boolean)
    : null;
  if (status?.some((value) => !SAFE_STATUS.has(value))) throw routeError("COMPOSE_STATUS_INVALID", "Compose status is invalid");
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw routeError("COMPOSE_PAGE_SIZE_INVALID", "Compose page size is invalid");
  let sourceEmailId = null;
  if (query.source_email_id !== undefined) {
    const raw = typeof query.source_email_id === "string"
      ? query.source_email_id
      : (typeof query.source_email_id === "number" ? String(query.source_email_id) : "");
    if (!/^[1-9]\d*$/.test(raw)) {
      throw routeError("INVALID_ARGUMENT", "Compose source_email_id must be a positive integer");
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw routeError("INVALID_ARGUMENT", "Compose source_email_id must be a positive integer");
    }
    sourceEmailId = parsed;
  }
  return { status, limit, ...(sourceEmailId === null ? {} : { source_email_id: sourceEmailId }) };
}

function parseExpectedVersion(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw routeError("COMPOSE_VERSION_INVALID", "Compose expected_version is invalid");
  return parsed;
}

function parseUploadQuery(query) {
  if (!isPlainObject(query)) throw routeError("COMPOSE_QUERY_INVALID", "Compose upload query is invalid");
  const allowed = new Set(["request_id", "expected_version", "filename", "media_type"]);
  const unknown = Object.keys(query).filter((field) => !allowed.has(field));
  if (unknown.length > 0) throw routeError("COMPOSE_QUERY_INVALID", "Compose upload query contains unsupported fields", 400, { fields: unknown });
  if (typeof query.request_id !== "string" || typeof query.filename !== "string") {
    throw routeError("COMPOSE_INPUT_INVALID", "Compose upload metadata is incomplete");
  }
  return {
    request_id: query.request_id,
    expected_version: parseExpectedVersion(query.expected_version),
    filename: query.filename,
    ...(query.media_type === undefined ? {} : { media_type: query.media_type }),
  };
}

function sameOrigin(request) {
  if (request.headers["x-zymail-ui"] !== "1") return false;
  const fetchSite = request.headers["sec-fetch-site"];
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return origin === `http://${request.headers.host}` && new URL(origin).hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function guardMutation(request, reply, { binary = false } = {}) {
  if (!sameOrigin(request)) return sendError(reply, routeError("SAME_ORIGIN_REQUIRED", "Compose mutations require a local same-origin request", 403));
  const contentType = String(request.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
  const valid = binary ? contentType === "application/octet-stream" : contentType === "application/json";
  if (!valid) return sendError(reply, routeError("CONTENT_TYPE_INVALID", binary ? "Compose uploads require binary content" : "Compose mutations require JSON", 415));
  return null;
}

export async function composeSessionRoutes(app, {
  composeService,
  sendService,
  sessionService,
} = {}) {
  if (!composeService || typeof composeService.getSession !== "function" || typeof composeService.createSession !== "function") {
    throw new TypeError("Compose session routes require composeService");
  }
  if (!sendService || typeof sendService.send !== "function" || typeof sendService.verify !== "function") {
    throw new TypeError("Compose session routes require sendService");
  }
  if (!sessionService || typeof sessionService.validateHost !== "function" || typeof sessionService.authenticate !== "function") {
    throw new TypeError("Compose session routes require sessionService");
  }

  app.addHook("onRequest", async (request, reply) => {
    try {
      const hostResult = sessionService.validateHost(request.headers.host);
      if (!hostResult?.ok) return sendError(reply, routeError("INVALID_HOST", "Request host is not an actual local listener", 403));
      const session = sessionService.authenticate(request);
      if (!session?.ok) return sendError(reply, routeError("LOCAL_SESSION_REQUIRED", "A valid local session is required", 401));
      request.composeSession = session;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/compose-sessions", async (request, reply) => {
    try {
      if (composeService.pruneStaleSessions) {
        await composeService.pruneStaleSessions().catch(() => {});
      }
      return sendSuccess(reply, composeService.listSessions(parseListQuery(request.query)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/compose-sessions/:compose_id", async (request, reply) => {
    try {
      assertNoQuery(request.query);
      return sendSuccess(reply, composeService.getSession(request.params.compose_id));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/compose-sessions", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      return sendSuccess(reply, await composeService.createSession(parseBody(request.body, CREATE_FIELDS)), 201);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch("/api/compose-sessions/:compose_id", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      return sendSuccess(reply, await composeService.updateSession(request.params.compose_id, parseBody(request.body, UPDATE_FIELDS)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/compose-sessions/:compose_id/attachments", async (request, reply) => {
    const guard = guardMutation(request, reply, { binary: true });
    if (guard) return guard;
    try {
      const input = parseUploadQuery(request.query);
      if (!Buffer.isBuffer(request.body)) throw routeError("COMPOSE_ATTACHMENT_BYTES_INVALID", "Compose upload body is invalid");
      return sendSuccess(reply, await composeService.addAttachment(request.params.compose_id, { ...input, bytes: request.body }), 201);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/compose-sessions/:compose_id/attachments/:attachment_id/remove", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      return sendSuccess(reply, await composeService.removeAttachment(
        request.params.compose_id,
        request.params.attachment_id,
        parseBody(request.body, ACTION_FIELDS),
      ));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/compose-sessions/:compose_id/discard", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      return sendSuccess(reply, await composeService.discardSession(request.params.compose_id, parseBody(request.body, ACTION_FIELDS)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/compose-sessions/:compose_id/send", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const body = parseBody(request.body, SEND_FIELDS);
      if (Object.hasOwn(body, "force") && typeof body.force !== "boolean") {
        throw routeError("COMPOSE_INPUT_INVALID", "Compose force flag is invalid");
      }
      return sendSuccess(reply, await sendService.send({
        composeId: request.params.compose_id,
        expectedVersion: body.expected_version,
        requestId: body.request_id,
        force: body.force === true,
      }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/compose-sessions/:compose_id/send/:send_id", async (request, reply) => {
    try {
      assertNoQuery(request.query);
      return sendSuccess(reply, sendService.getSendAttempt({ composeId: request.params.compose_id, sendId: request.params.send_id }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/compose-sessions/:compose_id/send/:send_id/verify", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      parseBody(request.body, VERIFY_FIELDS);
      return sendSuccess(reply, await sendService.verify({ composeId: request.params.compose_id, sendId: request.params.send_id }));
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
