import { isIdempotencyKey, isPublicId, newPublicId } from "../../../workspace/ids.js";
import { WorkspaceError } from "../../../workspace/errors.js";
import { toPublicSensitivity } from "../../../workspace/sensitivity.js";
import { DEFAULT_DETAIL_LIMIT } from "../../../workspace/contexts.js";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const CONTEXT_KINDS = new Set(["project", "topic"]);
const CONTEXT_STATUSES = new Set(["active", "archived"]);
const LIST_QUERY_FIELDS = new Set(["kind", "status", "query", "page_size", "after"]);
const TIMELINE_QUERY_FIELDS = new Set(["page_size", "after"]);
const CREATE_FIELDS = new Set(["request_id", "kind", "title", "summary", "reason"]);
const REVISE_FIELDS = new Set(["request_id", "expected_version", "title", "summary", "status", "reason"]);
const LINK_FIELDS = new Set(["request_id", "expected_version", "target", "reason"]);

function routeError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function requestId() {
  return newPublicId("req");
}

function sendError(reply, error) {
  const value = error instanceof WorkspaceError
    ? error
    : routeError("CONTEXT_INTERNAL_ERROR", "Context operation failed", 500, undefined, true);
  const id = requestId();
  return reply
    .code(value.status || 500)
    .header("Cache-Control", "no-store")
    .header("X-Request-Id", id)
    .send(value.toPublic(id));
}

function sendSuccess(reply, body, status = 200) {
  const id = requestId();
  return reply
    .code(status)
    .header("Cache-Control", "no-store")
    .header("X-Request-Id", id)
    .send({ ...body, request_id: id });
}

function sendMutation(reply, body, status, fallbackRequestId) {
  // `request_id` is published as an idempotency key, so a caller's own id must
  // be validated as one. Treating it as a public id here meant a caller that
  // obeyed the published contract had its id silently replaced by a minted
  // one — losing replay and idempotency without any error saying so.
  const id = isIdempotencyKey(body?.request_id, "req")
    ? body.request_id
    : (isIdempotencyKey(fallbackRequestId, "req") ? fallbackRequestId : requestId());
  return reply
    .code(status)
    .header("Cache-Control", "no-store")
    .header("X-Request-Id", id)
    .send({ ...body, request_id: id });
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertQueryObject(query, allowed, code = "CONTEXT_QUERY_INVALID") {
  const prototype = query && typeof query === "object" && !Array.isArray(query)
    ? Object.getPrototypeOf(query)
    : null;
  const queryObject = prototype === Object.prototype
    || prototype === null
    || (prototype && Object.getPrototypeOf(prototype) === null);
  if (!queryObject) throw routeError(code, "Context query is invalid");
  const fields = Reflect.ownKeys(query);
  if (fields.some((field) => typeof field !== "string" || !allowed.has(field) || Array.isArray(query[field]))) {
    throw routeError(code, "Context query contains an unknown or duplicate field");
  }
}

function parsePageSize(value) {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  if (typeof value !== "string" || !/^\d+$/u.test(value)) throw routeError("CONTEXT_PAGE_SIZE_INVALID", "Context page_size is invalid");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PAGE_SIZE) {
    throw routeError("CONTEXT_PAGE_SIZE_INVALID", "Context page_size is invalid", 400, { max: MAX_PAGE_SIZE });
  }
  return parsed;
}

function parseListQuery(query) {
  assertQueryObject(query, LIST_QUERY_FIELDS);
  const kind = query.kind === undefined ? null : query.kind;
  const status = query.status === undefined ? null : query.status;
  const search = query.query === undefined ? null : query.query;
  const after = query.after === undefined ? null : query.after;
  if (kind !== null && (typeof kind !== "string" || !CONTEXT_KINDS.has(kind))) throw routeError("CONTEXT_KIND_INVALID", "Context kind is invalid");
  if (status !== null && (typeof status !== "string" || !CONTEXT_STATUSES.has(status))) throw routeError("CONTEXT_STATUS_INVALID", "Context status is invalid");
  if (search !== null && (typeof search !== "string" || Array.from(search).length > 200)) throw routeError("CONTEXT_QUERY_INVALID", "Context query is invalid");
  if (after !== null && !isPublicId(after, "ctx")) throw routeError("CONTEXT_CURSOR_INVALID", "Context cursor is invalid");
  return { kind, status, query: search, after, limit: parsePageSize(query.page_size) };
}

function parseTimelineQuery(query) {
  assertQueryObject(query, TIMELINE_QUERY_FIELDS);
  const after = query.after === undefined ? null : query.after;
  if (after !== null && !isPublicId(after, "ce")) throw routeError("CONTEXT_EVENT_CURSOR_INVALID", "Context event cursor is invalid");
  return { after, limit: parsePageSize(query.page_size) };
}

function assertNoQuery(query) {
  assertQueryObject(query, new Set(), "CONTEXT_QUERY_INVALID");
}

function parseId(value, prefix, code, label) {
  if (!isPublicId(value, prefix)) throw routeError(code, `${label} is invalid`);
  return value;
}

function parseBody(body, allowed, code) {
  if (!isPlainObject(body)) throw routeError(code, "Context request body is invalid");
  const fields = Reflect.ownKeys(body);
  if (fields.some((field) => typeof field !== "string" || !allowed.has(field))) {
    throw routeError(code, "Context request body contains an unknown field");
  }
  return body;
}

function guardMutation(request, reply) {
  const fetchSite = request.headers["sec-fetch-site"];
  const origin = request.headers.origin;
  if (request.headers["x-zymail-ui"] !== "1" || fetchSite !== "same-origin" || !origin) {
    return sendError(reply, routeError("SAME_ORIGIN_REQUIRED", "Context mutations require a same-origin request", 403));
  }
  if (origin !== `http://${request.headers.host}`) {
    return sendError(reply, routeError("SAME_ORIGIN_REQUIRED", "Context mutations require a same-origin request", 403));
  }
  const contentType = typeof request.headers["content-type"] === "string"
    ? request.headers["content-type"].split(";", 1)[0].trim().toLowerCase()
    : "";
  if (contentType !== "application/json") {
    return sendError(reply, routeError("CONTENT_TYPE_INVALID", "Context mutations require JSON", 415));
  }
  return null;
}

function pick(value, fields) {
  if (!isPlainObject(value)) throw routeError("CONTEXT_INTERNAL_ERROR", "Context response is unavailable", 500, undefined, true);
  return Object.fromEntries(fields.filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]]));
}

function publicContext(value) {
  return pick(value, [
    "schema_version",
    "context_id",
    "version",
    "kind",
    "title",
    "summary",
    "status",
    "situation_count",
    "knowledge_count",
    "created_at",
    "updated_at",
  ]);
}

function publicEvent(value) {
  return pick(value, ["schema_version", "event_id", "context_id", "version", "event_type", "actor", "reason", "created_at"]);
}

function publicSituation(value) {
  return pick(value, [
    "schema_version",
    "situation_id",
    "version",
    "title",
    "priority",
    "status",
    "deadline_at",
    "next_follow_up_at",
    "updated_at",
  ]);
}

function publicKnowledge(value) {
  const result = pick(value, ["schema_version", "entry_id", "version", "kind", "sensitivity", "status", "updated_at"]);
  if (Object.hasOwn(result, "sensitivity")) {
    try {
      result.sensitivity = toPublicSensitivity(result.sensitivity);
    } catch {
      throw routeError("CONTEXT_INTERNAL_ERROR", "Context knowledge sensitivity is unavailable", 500, undefined, true);
    }
  }
  result.current_revision = value.current_revision === null || value.current_revision === undefined
    ? null
    : pick(value.current_revision, ["revision_id", "revision_no", "title", "created_at"]);
  return result;
}

function safeCount(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function publicEvidence(value, metadata, limit) {
  const result = pick(value, ["email_ids", "thread_ids", "email_count", "thread_count"]);
  if (!Array.isArray(result.email_ids) || !Array.isArray(result.thread_ids)) {
    throw routeError("CONTEXT_INTERNAL_ERROR", "Context evidence is unavailable", 500, undefined, true);
  }
  const emailMetadata = isPlainObject(metadata?.email) ? metadata.email : {};
  const threadMetadata = isPlainObject(metadata?.thread) ? metadata.thread : {};
  const rawEmailIds = result.email_ids;
  const rawThreadIds = result.thread_ids;
  result.email_ids = rawEmailIds.slice(0, limit);
  result.thread_ids = rawThreadIds.slice(0, limit);
  result.email_count = Math.max(
    rawEmailIds.length,
    safeCount(result.email_count, rawEmailIds.length),
    safeCount(emailMetadata.total_count, rawEmailIds.length),
  );
  result.thread_count = Math.max(
    rawThreadIds.length,
    safeCount(result.thread_count, rawThreadIds.length),
    safeCount(threadMetadata.total_count, rawThreadIds.length),
  );
  return result;
}

function publicDetail(value) {
  if (!isPlainObject(value)) throw routeError("CONTEXT_INTERNAL_ERROR", "Context detail is unavailable", 500, undefined, true);
  const metadata = isPlainObject(value.detail) ? value.detail : {};
  const rawSituations = Array.isArray(value.linked_situations) ? value.linked_situations : [];
  const rawKnowledge = Array.isArray(value.linked_knowledge) ? value.linked_knowledge : [];
  const rawTimeline = Array.isArray(value.timeline) ? value.timeline : [];
  const publicSituations = rawSituations.slice(0, DEFAULT_DETAIL_LIMIT).map(publicSituation);
  const publicKnowledgeItems = rawKnowledge.slice(0, DEFAULT_DETAIL_LIMIT).map(publicKnowledge);
  const publicTimeline = rawTimeline.slice(0, DEFAULT_DETAIL_LIMIT).map(publicEvent);
  const evidenceMetadata = isPlainObject(metadata.derived_mail_thread_evidence)
    ? metadata.derived_mail_thread_evidence
    : {};
  const publicEvidenceValue = publicEvidence(value.derived_mail_thread_evidence, evidenceMetadata, DEFAULT_DETAIL_LIMIT);
  return {
    context: publicContext(value.context),
    linked_situations: publicSituations,
    linked_knowledge: publicKnowledgeItems,
    derived_mail_thread_evidence: publicEvidenceValue,
    timeline: publicTimeline,
  };
}

function publicMutation(value) {
  if (!isPlainObject(value)) throw routeError("CONTEXT_INTERNAL_ERROR", "Context mutation result is unavailable", 500, undefined, true);
  return {
    context: publicContext(value.context),
    event: publicEvent(value.event),
    audit_event_id: value.audit_event_id,
    request_id: value.request_id,
  };
}

function publicListResult(result, pageSize) {
  const items = Array.isArray(result) ? result : result?.data;
  if (!Array.isArray(items)) throw routeError("CONTEXT_INTERNAL_ERROR", "Context list is unavailable", 500, undefined, true);
  const data = items.slice(0, pageSize).map(publicContext);
  const suppliedNext = !Array.isArray(result) && isPublicId(result.next_after, "ctx") ? result.next_after : null;
  const next = suppliedNext || (items.length >= pageSize && data.length > 0 ? data.at(-1).context_id : null);
  return { data, next_after: next };
}

function publicTimelineResult(result, pageSize) {
  const items = Array.isArray(result) ? result : result?.data;
  if (!Array.isArray(items)) throw routeError("CONTEXT_INTERNAL_ERROR", "Context timeline is unavailable", 500, undefined, true);
  const data = items.slice(0, pageSize).map(publicEvent);
  const suppliedNext = !Array.isArray(result) && isPublicId(result.next_after, "ce") ? result.next_after : null;
  const next = suppliedNext || (items.length >= pageSize && data.length > 0 ? data.at(-1).event_id : null);
  return { data, next_after: next };
}

export async function contextRoutes(app, { contextService, sessionService } = {}) {
  if (!contextService
    || typeof contextService.list !== "function"
    || typeof contextService.get !== "function"
    || typeof contextService.timeline !== "function"
    || typeof contextService.create !== "function"
    || typeof contextService.revise !== "function"
    || typeof contextService.link !== "function"
    || typeof contextService.unlink !== "function") {
    throw new TypeError("Context routes require contextService");
  }
  if (!sessionService || typeof sessionService.validateHost !== "function" || typeof sessionService.authenticate !== "function") {
    throw new TypeError("Context routes require sessionService");
  }

  app.addHook("onRequest", async (request, reply) => {
    try {
      const hostResult = sessionService.validateHost(request.headers.host);
      if (!hostResult?.ok) return sendError(reply, routeError("INVALID_HOST", "Request host is not an actual local listener", 403));
      const session = sessionService.authenticate(request);
      if (!session?.ok) return sendError(reply, routeError("LOCAL_SESSION_REQUIRED", "A valid local session is required", 401));
      request.contextSession = session;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/workspace/contexts", async (request, reply) => {
    try {
      const filters = parseListQuery(request.query);
      const result = await contextService.list(filters);
      return sendSuccess(reply, publicListResult(result, filters.limit));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/workspace/contexts", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const body = parseBody(request.body, CREATE_FIELDS, "CONTEXT_CREATE_REQUEST_INVALID");
      const result = await contextService.create({ ...body, actor: "local_user" });
      return sendMutation(reply, publicMutation(result), 201, body.request_id);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/workspace/contexts/:context_id/timeline", async (request, reply) => {
    try {
      const contextId = parseId(request.params.context_id, "ctx", "CONTEXT_ID_INVALID", "Context ID");
      const query = parseTimelineQuery(request.query);
      const result = await contextService.timeline({ context_id: contextId, ...query });
      return sendSuccess(reply, publicTimelineResult(result, query.limit));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/workspace/contexts/:context_id", async (request, reply) => {
    try {
      const contextId = parseId(request.params.context_id, "ctx", "CONTEXT_ID_INVALID", "Context ID");
      assertNoQuery(request.query);
      const result = await contextService.get({ context_id: contextId });
      return sendSuccess(reply, publicDetail(result));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch("/api/workspace/contexts/:context_id", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const contextId = parseId(request.params.context_id, "ctx", "CONTEXT_ID_INVALID", "Context ID");
      const body = parseBody(request.body, REVISE_FIELDS, "CONTEXT_REVISE_REQUEST_INVALID");
      const result = await contextService.revise({ ...body, context_id: contextId, actor: "local_user" });
      return sendMutation(reply, publicMutation(result), 200, body.request_id);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  for (const [path, method, serviceMethod, errorCode] of [
    ["/api/workspace/contexts/:context_id/links", "link", "link", "CONTEXT_LINK_REQUEST_INVALID"],
    ["/api/workspace/contexts/:context_id/unlink", "unlink", "unlink", "CONTEXT_UNLINK_REQUEST_INVALID"],
  ]) {
    app.post(path, async (request, reply) => {
      const guard = guardMutation(request, reply);
      if (guard) return guard;
      try {
        const contextId = parseId(request.params.context_id, "ctx", "CONTEXT_ID_INVALID", "Context ID");
        const body = parseBody(request.body, LINK_FIELDS, errorCode);
        const result = await contextService[serviceMethod]({ ...body, context_id: contextId, actor: "local_user" });
        return sendMutation(reply, publicMutation(result), 200, body.request_id);
      } catch (error) {
        return sendError(reply, error);
      }
    });
  }
}
