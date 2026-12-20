/**
 * The four knowledge routes.
 *
 * knowledge_search / knowledge_read / knowledge_write / knowledge_operation,
 * exactly as `contracts/tools-manifest.json` declares them and no others. The
 * old knowledge, candidate and shadow routes are not kept as aliases: a caller
 * that still speaks to them gets an answer that says the route is gone, not an
 * empty success that looks like "nothing to report".
 *
 * Two rules shape everything here.
 *
 * The route decides transport and nothing else. Identity comes from the local
 * session, the input and output are held to the published schemas by
 * `src/knowledge/contracts.js`, and the answer comes from the domain service
 * that already enforced scope, sensitivity and budget. There is no knowledge
 * query and no knowledge rule in this file; the moment there is, the route and
 * the service can disagree about the same question, which is the failure this
 * whole module exists to remove.
 *
 * That includes errors. A refusal is an output too: it is built by the same
 * `errors.js` the services use and held to `tool-error.schema.json` before it
 * leaves, so a 403 from the same-origin guard and a 409 from the write service
 * are the same shape of thing. Building the envelope here instead is how a
 * caller ends up parsing two different error languages depending on which layer
 * refused it.
 *
 * The caller never names who it is. `principal` and the authorised scope are
 * read off the session and off what this installation declares it owns, so a
 * request body cannot widen its own access.
 */
import { assertKnowledgeOutput, normalizeKnowledgeInput } from "../../../knowledge/contracts.js";
import { KnowledgeError, httpStatusForKnowledgeError, toolErrorResult } from "../../../knowledge/errors.js";
import { createLocalKnowledgePrincipal } from "../../../knowledge/policy.js";
import { requireSameOriginMutation, requireSameOriginRead } from "../request-security.js";

// The interface contract caps every request body at 1 MiB and says to reject
// rather than truncate: a document that arrived short must not look whole.
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Refusals that mean "you may not see this".
 *
 * `errors.js` only hands identifiers back to a caller that already has the
 * authority, because a 403 or 404 carrying an `entry_id` is an existence
 * oracle. The service cannot decide this on its own -- it is the transport that
 * knows whether the request ever established authority -- so the route derives
 * it here, and derives it from the catalogue rather than from anything the
 * caller sent. Every other entry in the catalogue is a refusal about *doing*
 * something to an object the caller demonstrably reached, which is exactly the
 * case `next_action: read_current_and_rebase` depends on: a version conflict
 * the client cannot locate is not actionable.
 */
const REFUSALS_WITHOUT_AUTHORITY = new Set(["CAPABILITY_DENIED", "OBJECT_NOT_AVAILABLE"]);

function authorizedFor(error) {
  return error instanceof KnowledgeError && !REFUSALS_WITHOUT_AUTHORITY.has(error.code);
}

/**
 * A refusal that happened before a domain service was reached.
 *
 * These carry their own status because the catalogue has no code for "you are
 * not logged in" or "that JSON was malformed", and inventing catalogue entries
 * for transport would give domain errors a vocabulary they do not need. The
 * code is still a plain string as far as `error.schema.json` is concerned, so
 * these arrive at the caller in the same envelope as everything else.
 */
function transportRefusal(code, status, message) {
  return Object.freeze({ transportRefusal: true, code, status, message });
}

function refusedToAct() {
  return transportRefusal("LOCAL_SESSION_REQUIRED", 401, "A valid local session is required");
}

function refusedHost() {
  return transportRefusal("INVALID_HOST", 403, "Request host is not an actual local listener");
}

function refusedOrigin() {
  return transportRefusal("SAME_ORIGIN_REQUIRED", 403, "Local same-origin request required");
}

/** Fastify's own failures, restated in the catalogue's terms. */
function classify(error) {
  if (error?.transportRefusal) return { status: error.status, code: error.code, message: error.message };
  if (error instanceof KnowledgeError) {
    return { status: httpStatusForKnowledgeError(error), code: error.code, message: error.message };
  }
  const code = typeof error?.code === "string" ? error.code : "";
  if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
    return { status: 413, code: "PAYLOAD_TOO_LARGE", message: "Knowledge request exceeds the size limit" };
  }
  if (code === "FST_ERR_CTP_EMPTY_JSON_BODY" || code === "FST_ERR_CTP_INVALID_JSON_BODY" || error instanceof SyntaxError) {
    return { status: 422, code: "INVALID_ARGUMENT", message: "Request body could not be read as JSON" };
  }
  if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
    return { status: 422, code: "INVALID_ARGUMENT", message: "JSON request required" };
  }
  // Anything unrecognised is COMMAND_FAILED, never a 200 and never an echo of
  // whatever the failure happened to say.
  return { status: 500, code: "COMMAND_FAILED", message: "Knowledge request failed" };
}

/**
 * Send a refusal, held to `tool-error.schema.json` before it leaves.
 *
 * `tool` names the contract the envelope is checked against -- the manifest
 * declares `tool-error` as an output of all four tools, so an error is held to
 * exactly the same published promise as a success. A refusal that cannot be
 * built to shape is replaced by the catalogue's generic COMMAND_FAILED rather
 * than sent malformed: a caller that cannot parse the error cannot tell a
 * refusal from an outage.
 */
function sendError(reply, tool, error) {
  const { status, code, message } = classify(error);
  let body = null;
  let finalStatus = status;
  try {
    // Only a domain error goes through the catalogue, because only a domain
    // error can say whether the caller was authorized to be told which object
    // it names. A transport failure carries no identifiers to leak, and its
    // code was decided by `classify` above -- handing it to the catalogue would
    // quietly rewrite every 413 and every malformed body as COMMAND_FAILED.
    body = error instanceof KnowledgeError
      ? toolErrorResult(error, { authorized: authorizedFor(error) })
      : { schema_version: 2, error: { code, message, retryable: false, next_action: "none", details: {} } };
    assertKnowledgeOutput(tool, body);
  } catch {
    // Built literally rather than through the catalogue, so the path that
    // exists precisely because something went wrong cannot itself go wrong.
    body = {
      schema_version: 2,
      error: {
        code: "COMMAND_FAILED",
        message: "Knowledge request failed",
        retryable: false,
        next_action: "none",
        details: {},
      },
    };
    finalStatus = 500;
  }
  return reply.code(finalStatus).header("Cache-Control", "no-store").send(body);
}

function sendResult(reply, tool, payload, status = 200) {
  // Held to the published schema before it leaves. A route that forwards
  // whatever the service happened to return is how a consumer ends up parsing
  // a shape nobody promised it.
  assertKnowledgeOutput(tool, payload);
  return reply.code(status).header("Cache-Control", "no-store").send(payload);
}

/**
 * Run a shared same-origin guard without letting it write the response.
 *
 * The guards are the app's existing CSRF boundary and are not reimplemented
 * here. They answer by sending, which would put `{ code, message }` on the wire
 * instead of the published envelope, so they are handed a sink that records
 * the refusal and lets this route answer in the one shape every caller of these
 * four routes is promised.
 */
function sameOrigin(guard, request) {
  let refused = false;
  const sink = {
    code() { return sink; },
    send() { refused = true; return sink; },
  };
  const allowed = guard(request, sink);
  return allowed && !refused ? { ok: true } : { ok: false };
}

export async function knowledgeRoutes(app, {
  sessionService,
  searchService,
  readService,
  writeService,
  operationService,
} = {}) {
  if (!sessionService?.authenticate) throw new TypeError("Knowledge routes require a session service");
  for (const [name, service] of Object.entries({ searchService, readService, writeService, operationService })) {
    if (!service) throw new TypeError(`Knowledge routes require ${name}`);
  }

  // Scoped to this plugin, so a 413 from the body limit and a malformed body
  // leave as the published envelope instead of Fastify's default shape.
  app.setErrorHandler((error, _request, reply) => sendError(reply, "knowledge_search", error));

  /**
   * The person at the keyboard, or nobody.
   *
   * `authenticate` is the same check every other state-changing route in this
   * app already makes; nothing here trusts a header or a body field for it. The
   * session object is reduced to the fact that it passed rather than carried
   * through, so no cookie material can reach the domain layer.
   */
  function principalFor(request) {
    if (!sessionService.validateHost(request.headers.host).ok) return { refused: refusedHost() };
    const session = sessionService.authenticate(request);
    if (!session.ok) return { refused: refusedToAct() };
    return { principal: createLocalKnowledgePrincipal({ session: { authenticated: true } }) };
  }

  function run(tool, handler) {
    return async (request, reply) => {
      try {
        await handler(request, reply);
      } catch (error) {
        if (!reply.sent) sendError(reply, tool, error);
      }
    };
  }

  function guarded(tool, guard, request, reply) {
    const origin = sameOrigin(guard, request);
    if (!origin.ok) {
      sendError(reply, tool, refusedOrigin());
      return null;
    }
    return principalFor(request);
  }

  app.post("/api/knowledge/search", { bodyLimit: MAX_BODY_BYTES }, run("knowledge_search", async (request, reply) => {
    const who = guarded("knowledge_search", requireSameOriginRead, request, reply);
    if (!who) return;
    if (who.refused) return sendError(reply, "knowledge_search", who.refused);
    const input = normalizeKnowledgeInput("knowledge_search", request.body);
    const result = await searchService.search({
      principal: who.principal,
      scope_id: input.scope_id,
      query: input.query,
      purpose: input.purpose,
      status: input.status,
      kinds: input.kinds,
      tags: input.tags,
      include_expired: input.include_expired,
      limit: input.limit,
      cursor: input.cursor,
    });
    return sendResult(reply, "knowledge_search", result);
  }));

  app.post("/api/knowledge/read", { bodyLimit: MAX_BODY_BYTES }, run("knowledge_read", async (request, reply) => {
    const who = guarded("knowledge_read", requireSameOriginRead, request, reply);
    if (!who) return;
    if (who.refused) return sendError(reply, "knowledge_read", who.refused);
    const input = normalizeKnowledgeInput("knowledge_read", request.body);
    const result = await readService.read({
      principal: who.principal,
      scope_id: input.scope_id,
      items: input.items,
      max_chars: input.max_chars,
    });
    return sendResult(reply, "knowledge_read", result);
  }));

  app.post("/api/knowledge/write", { bodyLimit: MAX_BODY_BYTES }, run("knowledge_write", async (request, reply) => {
    const who = guarded("knowledge_write", requireSameOriginMutation, request, reply);
    if (!who) return;
    if (who.refused) return sendError(reply, "knowledge_write", who.refused);
    const input = normalizeKnowledgeInput("knowledge_write", request.body);
    const result = await writeService.execute({
      principal: who.principal,
      commands: input.commands,
      return_view: input.return_view,
      authorization_ref: input.authorization_ref,
    });
    return sendResult(reply, "knowledge_write", result);
  }));

  app.get("/api/operations/:operation_id", run("knowledge_operation", async (request, reply) => {
    const who = guarded("knowledge_operation", requireSameOriginRead, request, reply);
    if (!who) return;
    if (who.refused) return sendError(reply, "knowledge_operation", who.refused);
    const input = normalizeKnowledgeInput("knowledge_operation", {
      operation_id: request.params.operation_id,
    });
    // `operationResult` takes no principal: an operation receipt is this
    // installation's own ledger and the route has already established that the
    // caller is its owner. Recorded in the T13 handoff as the one place where
    // the route holds an authorisation the service does not re-check.
    const result = await operationService.operationResult(input.operation_id);
    return sendResult(reply, "knowledge_operation", result);
  }));
}
