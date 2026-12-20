/**
 * The workspace HTTP surface that survives epoch 2.
 *
 * What is left is the situation surface: situations are a workspace concept the
 * epoch keeps, the WebUI still calls them on every attempt to group mail, and
 * their service already reads only epoch-2 tables.
 *
 * Everything else this file used to serve is gone rather than stubbed. The
 * candidate review queue, shadow runs, projections and their decisions, the
 * resource catalogue, exports, evidence lookup, the workspace search index and
 * the audit browse all belonged to the state machines the epoch exists to
 * delete, and a route that answers from a table that no longer exists is not a
 * compatibility layer -- it is a 500 waiting for a caller.
 *
 * Guarding is unchanged: loopback host, a valid local session, and same-origin
 * JSON for every mutation.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { assertPublicId, newPublicId } from "../../../workspace/ids.js";
import { WorkspaceError } from "../../../workspace/errors.js";
import { createKnowledgeTrustPolicyService } from '../../../knowledge/trust-policy.js';
import { createLocalKnowledgePrincipal } from '../../../knowledge/policy.js';
import { config } from '../../../config.js';
import { issueMaintenanceGrant } from '../../../knowledge/maintenance-grants.js';
import { createRuntimeSigner } from '../../../knowledge/runtime.js';
import { assertKnowledgeInput } from '../../../knowledge/contracts.js';

const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;
const PAGE_TOKEN_TTL_MS = 15 * 60 * 1000;
const SITUATION_STATUSES = new Set(["active", "waiting", "snoozed", "completed", "ignored"]);
const SITUATION_PRIORITIES = new Set(["P0", "P1", "P2"]);
const SITUATION_LIST_QUERY_FIELDS = new Set(["status", "priority", "after", "page_size", "page_token"]);
const SITUATION_CREATE_FIELDS = new Set([
  "request_id",
  "title",
  "description",
  "priority",
  "status",
  "deadline_at",
  "next_follow_up_at",
  "waiting_on",
  "email_ids",
  "thread_ids",
  "reason",
]);
const SITUATION_UPDATE_FIELDS = new Set([
  "request_id",
  "expected_version",
  "title",
  "description",
  "priority",
  "status",
  "deadline_at",
  "next_follow_up_at",
  "waiting_on",
  "reason",
]);
const SITUATION_EMAIL_LINK_FIELDS = new Set(["request_id", "expected_version", "email_id"]);
const SITUATION_THREAD_LINK_FIELDS = new Set(["request_id", "expected_version", "thread_id"]);
const SITUATION_REVIEW_FIELDS = new Set(["request_id", "expected_version", "observed_inbound_id"]);

function routeError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function requestId() {
  return newPublicId("req");
}

function sendError(reply, error, fallbackStatus = 500) {
  const value = error instanceof WorkspaceError
    ? error
    : error instanceof TypeError && /Invalid public id/.test(error.message)
      ? routeError("INVALID_ID", "Resource identifier is invalid", 400)
      : routeError("WORKSPACE_INTERNAL_ERROR", "Workspace operation failed", fallbackStatus, undefined, true);
  const id = requestId();
  return reply.code(value.status || fallbackStatus).header("Cache-Control", "no-store").header("X-Request-Id", id).send(value.toPublic(id));
}

function sendCode(reply, code, message, status, retryable = false) {
  const id = requestId();
  return reply.code(status).header("Cache-Control", "no-store").header("X-Request-Id", id).send({ code, message, request_id: id, retryable });
}

function collection(reply, data, { nextPageToken = null, snapshotVersion = 0, degraded = null } = {}) {
  const id = requestId();
  const degradedState = degraded === true ? { code: "DEGRADED", reason: "The requested view is using a fallback" } : degraded || null;
  return reply.header("Cache-Control", "no-store").header("X-Request-Id", id).send({
    data,
    next_page_token: nextPageToken,
    snapshot_version: snapshotVersion,
    degraded: degradedState,
    request_id: id,
  });
}

function parsePageSize(value) {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw routeError("PAGE_SIZE_INVALID", "page_size must be a positive integer", 400);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw routeError("PAGE_SIZE_INVALID", "page_size must be a positive integer", 400);
  return Math.min(parsed, MAX_PAGE_SIZE);
}

function parseSituationFilters(query = {}) {
  if (!query || typeof query !== "object" || Array.isArray(query)) throw routeError("SITUATION_FILTERS_INVALID", "Situation list filters are invalid", 400);
  const unknown = Object.keys(query).filter((key) => !SITUATION_LIST_QUERY_FIELDS.has(key));
  if (unknown.length > 0) throw routeError("SITUATION_FILTERS_INVALID", "Situation list filters contain an unknown field", 400);
  if (Object.keys(query).some((key) => Array.isArray(query[key]))) throw routeError("SITUATION_FILTERS_INVALID", "Situation list filters contain a duplicate field", 400);
  const filters = {};
  if (query.status !== undefined) {
    if (typeof query.status !== "string" || !SITUATION_STATUSES.has(query.status)) throw routeError("STATUS_INVALID", "Situation status is invalid", 400);
    filters.status = query.status;
  }
  if (query.priority !== undefined) {
    if (typeof query.priority !== "string" || !SITUATION_PRIORITIES.has(query.priority)) throw routeError("PRIORITY_INVALID", "Situation priority is invalid", 400);
    filters.priority = query.priority;
  }
  if (query.after !== undefined) {
    try {
      filters.after = assertPublicId(query.after, "sit");
    } catch {
      throw routeError("SITUATION_CURSOR_INVALID", "Situation cursor is invalid", 400);
    }
  }
  return filters;
}

function assertNoSituationQuery(query = {}) {
  if (!query || typeof query !== "object" || Array.isArray(query) || Object.keys(query).length > 0) throw routeError("SITUATION_FILTERS_INVALID", "Situation request contains an unknown query field", 400);
}

function parseSituationBody(body, allowed, code, message) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !allowed.has(key))) throw routeError(code, message, 400);
  return body;
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function decodeBase64url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("invalid base64url");
  return Buffer.from(value, "base64url");
}

function createPageTokenCodec({ clock = () => Date.now(), generation = () => "0", secret = randomBytes(32) } = {}) {
  const signingKey = Buffer.isBuffer(secret) ? secret : Buffer.from(secret);
  if (signingKey.length < 32) throw new TypeError("Page token secret must be at least 32 bytes");
  return Object.freeze({
    encode({ interfaceName, sort, filter, cursor, snapshotVersion }) {
      const payload = base64url(JSON.stringify({
        interface: interfaceName,
        sort,
        filter,
        cursor,
        snapshot_version: snapshotVersion,
        generation: generation(),
        expires_at: clock() + PAGE_TOKEN_TTL_MS,
      }));
      const signature = createHmac("sha256", signingKey).update(payload).digest("base64url");
      return `${payload}.${signature}`;
    },
    decode(token, expected) {
      try {
        if (typeof token !== "string") throw new Error("missing token");
        const [payload, signature, extra] = token.split(".");
        if (!payload || !signature || extra) throw new Error("invalid token shape");
        const actual = createHmac("sha256", signingKey).update(payload).digest();
        const provided = decodeBase64url(signature);
        if (actual.length !== provided.length || !timingSafeEqual(actual, provided)) throw new Error("invalid token signature");
        const body = JSON.parse(decodeBase64url(payload).toString("utf8"));
        if (body.interface !== expected.interfaceName || body.sort !== expected.sort || JSON.stringify(body.filter) !== JSON.stringify(expected.filter) || body.generation !== generation() || body.expires_at <= clock() || typeof body.cursor !== "string") throw new Error("invalid token claims");
        return body;
      } catch {
        throw routeError("INVALID_PAGE_TOKEN", "Page token is invalid or expired", 400);
      }
    },
  });
}

function guardWorkspace(request, reply, sessionService) {
  if (!sessionService?.validateHost(request.headers.host).ok) return sendCode(reply, "INVALID_HOST", "Request host is not an actual local listener", 403);
  const session = sessionService.authenticate(request);
  if (!session.ok) return sendCode(reply, session.code === "INVALID_HOST" ? "INVALID_HOST" : "LOCAL_SESSION_REQUIRED", "A valid local session is required", session.code === "INVALID_HOST" ? 403 : 401);
  request.workspaceSession = session;
}

function guardMutation(request, reply) {
  const fetchSite = request.headers["sec-fetch-site"];
  const origin = request.headers.origin;
  if (request.headers["x-zymail-ui"] !== "1" || fetchSite !== "same-origin" || !origin) {
    return sendCode(reply, "SAME_ORIGIN_REQUIRED", "Workspace mutations require a same-origin request", 403);
  }
  if ((fetchSite !== undefined && fetchSite !== "same-origin") || (origin !== undefined && origin !== `http://${request.headers.host}`)) {
    return sendCode(reply, "SAME_ORIGIN_REQUIRED", "Workspace mutations require a same-origin request", 403);
  }
  if (typeof request.headers["content-type"] !== "string" || request.headers["content-type"].split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return sendCode(reply, "CONTENT_TYPE_INVALID", "Workspace mutations require JSON", 415);
  }
  return null;
}

/**
 * The situation list's page-token stamp.
 *
 * It used to be a counter kept in the retired workspace key/value table. The audit
 * service now maintains the same monotonic number in `webui_meta`, so a token
 * still turns over when a situation is created or changed, and a reader still
 * cannot see a bumped counter without the event that caused it.
 */
function snapshotVersion(db) {
  const row = db.prepare("SELECT value FROM webui_meta WHERE key = 'workspace_generation'").get();
  return Number(row?.value || 0);
}

export async function workspaceRoutes(app, {
  db,
  situationService,
  sessionService,
  pageTokens,
  knowledgePolicyService,
  knowledgeSigner,
  hindsightStatus,
} = {}) {
  if (!db || !sessionService) throw new TypeError("Workspace routes require db and sessionService");
  const tokens = pageTokens || createPageTokenCodec({ generation: () => sessionService.generation });

  app.addHook("onRequest", async (request, reply) => guardWorkspace(request, reply, sessionService));
  const knowledgePolicy=knowledgePolicyService??createKnowledgeTrustPolicyService({accountNamespace:config.credentials.account});
  app.post('/api/workspace/knowledge-maintenance-grants',async(request,reply)=>{
    const refused=guardMutation(request,reply);if(refused)return refused;
    try{
      const body=request.body;
      if(!body||Object.keys(body).some(k=>!['command','target_principal_id','expires_at'].includes(k)))throw routeError('INVALID_ARGUMENT','Invalid maintenance request',422);
      const {commands:[command]}=assertKnowledgeInput('knowledge_write',{commands:[body.command]});
      if(command.capture_context?.mode!=='explicit_agent')throw routeError('INVALID_ARGUMENT','An explicit maintenance command is required',422);
      const existing=db.prepare("SELECT operation_id,status FROM workspace_operations WHERE scope_id=? AND principal_id=? AND kind='knowledge_write' AND request_key=? LIMIT 1")
        .get(command.scope_id,body.target_principal_id,command.request_id);
      if(existing)return reply.send({status:'already_recorded',operation_id:existing.operation_id});
      const expires_at=body.expires_at||new Date(Date.now()+10*60000).toISOString();
      const grant_ref=issueMaintenanceGrant({humanPrincipal:createLocalKnowledgePrincipal({session:{authenticated:true}}),targetPrincipalId:body.target_principal_id,
        command,scopeId:command.scope_id,expiresAt:expires_at,signer:knowledgeSigner??createRuntimeSigner({allowKeyCreation:true})});
      return reply.send({status:'issued',grant_ref,expires_at,request_id:command.request_id,target_principal_id:body.target_principal_id,scope_id:command.scope_id});
    }catch(error){return reply.code(error.code==='INVALID_ARGUMENT'?422:403).send({code:error.code||'CAPABILITY_DENIED',message:'Maintenance grant could not be issued'});}
  });
  app.get('/api/workspace/hindsight-status',async(_request,reply)=>reply.header('Cache-Control','no-store').send(hindsightStatus?.()??{state:'sync_deferred',configured:false,allow_write:false}));
  app.get('/api/workspace/knowledge-policy',async (_request,reply)=>{
    try{return reply.header('Cache-Control','no-store').send(knowledgePolicy.read());}catch(error){return sendError(reply,error);}
  });
  app.put('/api/workspace/knowledge-policy',async (request,reply)=>{
    const refused=guardMutation(request,reply);if(refused)return refused;
    try{
      if(!request.body||Object.keys(request.body).some(k=>!['expected_version','channels'].includes(k)))throw routeError('INVALID_ARGUMENT','Invalid policy request',422);
      return reply.send(knowledgePolicy.update({...request.body,principal:createLocalKnowledgePrincipal({session:{authenticated:true}})}));
    }catch(error){return reply.code(error.code==='REVISION_CONFLICT'?409:error.code==='INVALID_ARGUMENT'?422:403).send({code:error.code||'POLICY_UPDATE_FAILED',message:error.message});}
  });

  app.get("/api/workspace/situations", async (request, reply) => {
    try {
      if (!situationService?.list) throw routeError("WORKSPACE_CAPABILITY_DISABLED", "Situation service is unavailable", 503, undefined, true);
      const pageSize = parsePageSize(request.query?.page_size);
      const filters = parseSituationFilters(request.query);
      const currentSnapshot = snapshotVersion(db);
      let cursor = null;
      if (request.query?.page_token !== undefined) {
        const token = tokens.decode(request.query.page_token, { interfaceName: "situations", sort: "situation_id_asc", filter: filters });
        if (token.snapshot_version !== currentSnapshot) throw routeError("INVALID_PAGE_TOKEN", "Page token is invalid or expired", 400);
        cursor = token.cursor;
      }
      const listFilters = { ...filters, limit: pageSize + 1 };
      if (cursor !== null) listFilters.after = cursor;
      const result = situationService.list(listFilters);
      const items = Array.isArray(result) ? result : result?.data || result?.items || [];
      const hasMore = items.length > pageSize;
      const data = hasMore ? items.slice(0, pageSize) : items;
      const next = hasMore
        ? tokens.encode({ interfaceName: "situations", sort: "situation_id_asc", filter: filters, cursor: data.at(-1).situation_id, snapshotVersion: currentSnapshot })
        : null;
      return collection(reply, data, { nextPageToken: next, snapshotVersion: currentSnapshot });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/workspace/situations/:situation_id/history", async (request, reply) => {
    try {
      if (!situationService?.listHistory) throw routeError("WORKSPACE_CAPABILITY_DISABLED", "Situation service is unavailable", 503, undefined, true);
      assertNoSituationQuery(request.query);
      const data = situationService.listHistory(request.params.situation_id);
      return collection(reply, data, { snapshotVersion: snapshotVersion(db) });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/workspace/situations/:situation_id", async (request, reply) => {
    try {
      if (!situationService?.get) throw routeError("WORKSPACE_CAPABILITY_DISABLED", "Situation service is unavailable", 503, undefined, true);
      assertNoSituationQuery(request.query);
      const result = situationService.get(request.params.situation_id);
      const id = requestId();
      return reply.header("Cache-Control", "no-store").header("X-Request-Id", id).send({ ...result, request_id: id });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/workspace/situations", async (request, reply) => {
    try {
      const mutationGuard = guardMutation(request, reply);
      if (mutationGuard) return mutationGuard;
      if (!situationService?.create) throw routeError("WORKSPACE_CAPABILITY_DISABLED", "Situation service is unavailable", 503, undefined, true);
      assertNoSituationQuery(request.query);
      const body = parseSituationBody(request.body, SITUATION_CREATE_FIELDS, "SITUATION_CREATE_REQUEST_INVALID", "Situation create request is invalid");
      const result = situationService.create({ ...body, actor: "local_user" });
      return reply.code(201).header("Cache-Control", "no-store").header("X-Request-Id", result.request_id).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch("/api/workspace/situations/:situation_id", async (request, reply) => {
    try {
      const mutationGuard = guardMutation(request, reply);
      if (mutationGuard) return mutationGuard;
      if (!situationService?.update) throw routeError("WORKSPACE_CAPABILITY_DISABLED", "Situation service is unavailable", 503, undefined, true);
      assertNoSituationQuery(request.query);
      const body = parseSituationBody(request.body, SITUATION_UPDATE_FIELDS, "SITUATION_UPDATE_REQUEST_INVALID", "Situation update request is invalid");
      const result = situationService.update(request.params.situation_id, { ...body, actor: "local_user" });
      return reply.header("Cache-Control", "no-store").header("X-Request-Id", result.request_id).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/workspace/situations/:situation_id/emails", async (request, reply) => {
    try {
      const mutationGuard = guardMutation(request, reply);
      if (mutationGuard) return mutationGuard;
      if (!situationService?.attachEmail) throw routeError("WORKSPACE_CAPABILITY_DISABLED", "Situation service is unavailable", 503, undefined, true);
      assertNoSituationQuery(request.query);
      const body = parseSituationBody(request.body, SITUATION_EMAIL_LINK_FIELDS, "SITUATION_EMAIL_LINK_REQUEST_INVALID", "Situation email link request is invalid");
      const result = situationService.attachEmail(request.params.situation_id, { ...body, actor: "local_user" });
      return reply.header("Cache-Control", "no-store").header("X-Request-Id", result.request_id).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/workspace/situations/:situation_id/threads", async (request, reply) => {
    try {
      const mutationGuard = guardMutation(request, reply);
      if (mutationGuard) return mutationGuard;
      if (!situationService?.attachThread) throw routeError("WORKSPACE_CAPABILITY_DISABLED", "Situation service is unavailable", 503, undefined, true);
      assertNoSituationQuery(request.query);
      const body = parseSituationBody(request.body, SITUATION_THREAD_LINK_FIELDS, "SITUATION_THREAD_LINK_REQUEST_INVALID", "Situation thread link request is invalid");
      const result = situationService.attachThread(request.params.situation_id, { ...body, actor: "local_user" });
      return reply.header("Cache-Control", "no-store").header("X-Request-Id", result.request_id).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/workspace/situations/:situation_id/review", async (request, reply) => {
    try {
      const mutationGuard = guardMutation(request, reply);
      if (mutationGuard) return mutationGuard;
      if (!situationService?.review) throw routeError("WORKSPACE_CAPABILITY_DISABLED", "Situation service is unavailable", 503, undefined, true);
      assertNoSituationQuery(request.query);
      const body = parseSituationBody(request.body, SITUATION_REVIEW_FIELDS, "SITUATION_REVIEW_REQUEST_INVALID", "Situation review request is invalid");
      const result = situationService.review(request.params.situation_id, {
        ...body,
        actor: "local_user",
        request_id: body.request_id || requestId(),
      });
      return reply.header("Cache-Control", "no-store").header("X-Request-Id", result.request_id).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
