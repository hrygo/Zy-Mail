/**
 * The human approval surface for Agent-initiated recalls.
 *
 * Structurally the twin of the draft approval routes, and deliberately not
 * folded into them: a recall has no draft, so there is no `:draft_id` to hang
 * these under, and borrowing the draft path would mean a route that accepts a
 * draft id it then ignores.
 *
 * These routes grant permission and nothing else. There is no "approve and
 * recall" button here on purpose. A recall withdraws something already
 * delivered, and fusing the consent with the withdrawal would put both behind
 * one click -- which is the exact arrangement the two-step approval path exists
 * to prevent. The agent recalls in a later turn, as a separate auditable act.
 */
import { isIdempotencyKey, newPublicId } from "../../../workspace/ids.js";
import { WorkspaceError } from "../../../workspace/errors.js";

const PREVIEW_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const APPROVE_FIELDS = new Set(["expected_preview_hash"]);
const REJECT_FIELDS = new Set();
const REVOKE_FIELDS = new Set(["email_id", "reason"]);

function routeError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function sendError(reply, error) {
  const value = error instanceof WorkspaceError
    ? error
    : routeError("RECALL_APPROVAL_INTERNAL_ERROR", "Recall approval operation failed", 500, undefined, true);
  const id = newPublicId("req");
  return reply
    .code(value.status || 500)
    .header("Cache-Control", "no-store")
    .header("X-Request-Id", id)
    .send(value.toPublic(id));
}

function sendSuccess(reply, body, status = 200) {
  return reply.code(status).header("Cache-Control", "no-store").send(body);
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertNoQuery(query) {
  const prototype = query && typeof query === "object" && !Array.isArray(query)
    ? Object.getPrototypeOf(query)
    : null;
  const queryObject = prototype === Object.prototype
    || prototype === null
    || (prototype && Object.getPrototypeOf(prototype) === null);
  if (!queryObject || Reflect.ownKeys(query).length > 0) {
    throw routeError("RECALL_QUERY_INVALID", "Recall approval endpoint does not accept query fields", 400);
  }
}

function parseActionBody(body, allowed) {
  if (!isPlainObject(body)) throw routeError("RECALL_INPUT_INVALID", "Recall approval input is invalid", 400);
  const unknown = Reflect.ownKeys(body).filter((key) => typeof key !== "string" || !allowed.has(key));
  if (unknown.length > 0) {
    throw routeError("RECALL_INPUT_INVALID", "Recall approval input contains unknown fields", 400, { fields: unknown });
  }
  return { ...body };
}

function parseApprovalRequestId(value) {
  // The caller chooses this id at preview time, so it is an idempotency key and
  // not one of the 26-char base32 ids this product mints. Validating it as the
  // minted shape would refuse most ids the tool's own schema advertises, and an
  // approval nobody can open is an approval nobody can grant.
  if (!isIdempotencyKey(value, "req")) {
    throw routeError("APPROVAL_REQUEST_ID_INVALID", "Approval request ID is invalid", 400);
  }
  return value;
}

function parseEmailId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw routeError("RECALL_TARGET_INVALID", "Recall target email ID is invalid", 400);
  }
  return id;
}

/**
 * The click has to name the preview it is approving.
 *
 * Without the hash, a page left open in a tab could approve whatever the
 * request happens to name several minutes later -- after a resync moved the
 * message, or after the request was reused. That is the substitution this
 * design exists to prevent, and the hash is what makes it checkable.
 */
function assertApprovalBinding(body) {
  if (typeof body.expected_preview_hash !== "string" || !PREVIEW_HASH_PATTERN.test(body.expected_preview_hash)) {
    throw routeError("APPROVAL_BINDING_INVALID", "expected_preview_hash is required to approve", 400);
  }
}

/**
 * Mutations need a same-origin browser request.
 *
 * This is what makes the local session check above it meaningful: a page on
 * another origin cannot cause one of these to fire in a browser that already
 * holds a valid local session.
 */
function guardMutation(request, reply) {
  const fetchSite = request.headers["sec-fetch-site"];
  const origin = request.headers.origin;
  if (request.headers["x-zymail-ui"] !== "1" || fetchSite !== "same-origin" || !origin) {
    return sendError(reply, routeError("SAME_ORIGIN_REQUIRED", "Recall approval mutations require a same-origin request", 403));
  }
  if (origin !== `http://${request.headers.host}`) {
    return sendError(reply, routeError("SAME_ORIGIN_REQUIRED", "Recall approval mutations require a same-origin request", 403));
  }
  const contentType = typeof request.headers["content-type"] === "string"
    ? request.headers["content-type"].split(";", 1)[0].trim().toLowerCase()
    : "";
  if (contentType !== "application/json") {
    return sendError(reply, routeError("CONTENT_TYPE_INVALID", "Recall approval mutations require JSON", 415));
  }
  return null;
}

/** Fields the browser needs, and nothing that would leak the local account. */
const PUBLIC_FIELDS = [
  "approval_request_id",
  "purpose",
  "email_id",
  "server_mid",
  "mboxa",
  "preview_hash",
  "requested_actor",
  "status",
  "created_at",
  "expires_at",
  "approved_at",
  "approved_by",
  "consumed_at",
  "binding_current",
  "expired",
  "actionable",
  "confirmation_channel",
  "preview",
];

export function mailRecallApprovalRoutes(app, { sessionService, recallApprovalService } = {}) {
  if (!app || typeof app.addHook !== "function") {
    throw new TypeError("Recall approval routes require a fastify app");
  }
  if (!sessionService || typeof sessionService.validateHost !== "function" || typeof sessionService.authenticate !== "function") {
    throw new TypeError("Recall approval routes require a session service");
  }
  if (!recallApprovalService
    || typeof recallApprovalService.describeRequest !== "function"
    || typeof recallApprovalService.listForReview !== "function"
    || typeof recallApprovalService.approveFromLocalUi !== "function"
    || typeof recallApprovalService.rejectFromLocalUi !== "function"
    || typeof recallApprovalService.revokeForEmail !== "function") {
    throw new TypeError("Recall approval routes require a recall approval service");
  }

  const project = (value) => Object.fromEntries(
    PUBLIC_FIELDS.filter((field) => value[field] !== undefined).map((field) => [field, value[field]]),
  );

  // Both the local session and the request host are checked on every route
  // here, including the reads. An approval queue says who wants to withdraw
  // what, which is not something an unauthenticated caller should be able to
  // enumerate from a page the browser happens to have open.
  app.addHook("onRequest", async (request, reply) => {
    try {
      const hostResult = sessionService.validateHost(request.headers.host);
      if (!hostResult?.ok) {
        return sendError(reply, routeError("INVALID_HOST", "Request host is not an actual local listener", 403));
      }
      const session = sessionService.authenticate(request);
      if (!session?.ok) {
        return sendError(reply, routeError(
          session?.code === "INVALID_HOST" ? "INVALID_HOST" : "LOCAL_SESSION_REQUIRED",
          "A valid local session is required",
          session?.code === "INVALID_HOST" ? 403 : 401,
        ));
      }
    } catch (error) {
      return sendError(reply, error);
    }
    return undefined;
  });

  app.get("/api/mail-recall-approvals", async (request, reply) => {
    try {
      assertNoQuery(request.query);
      return sendSuccess(reply, {
        data: recallApprovalService.listForReview().map(project),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/mail-recall-approvals/:request_id", async (request, reply) => {
    try {
      assertNoQuery(request.query);
      const requestId = parseApprovalRequestId(request.params.request_id);
      return sendSuccess(reply, project(recallApprovalService.describeRequest(requestId)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-recall-approvals/:request_id/approve", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const requestId = parseApprovalRequestId(request.params.request_id);
      const body = parseActionBody(request.body, APPROVE_FIELDS);
      assertApprovalBinding(body);
      const current = recallApprovalService.describeRequest(requestId);
      // `approved_by` comes from the validated local session, never from the
      // request body, so a client cannot attribute an approval to someone else.
      recallApprovalService.approveFromLocalUi({
        request_id: requestId,
        email_id: current.email_id,
        expected_preview_hash: body.expected_preview_hash,
        approved_by: "local_user",
      });
      return sendSuccess(reply, {
        ...project(recallApprovalService.describeRequest(requestId)),
        // Stated plainly so the page never implies that clicking this button
        // withdrew anything.
        next_action: "The recall is approved. Return to the original chat and ask the agent to continue.",
        recalled: false,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-recall-approvals/:request_id/reject", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const requestId = parseApprovalRequestId(request.params.request_id);
      parseActionBody(request.body, REJECT_FIELDS);
      recallApprovalService.rejectFromLocalUi({ request_id: requestId, approved_by: "local_user" });
      return sendSuccess(reply, project(recallApprovalService.describeRequest(requestId)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // A literal "revoke" segment rather than `:request_id`, so revoking a
  // message's approvals does not parse "revoke" as an approval id.
  app.post("/api/mail-recall-approvals/revoke", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const body = parseActionBody(request.body, REVOKE_FIELDS);
      const emailId = parseEmailId(body.email_id);
      const revoked = recallApprovalService.revokeForEmail(emailId, {
        actor: "local_user",
        reason: typeof body.reason === "string" && body.reason !== "" ? body.reason : "revoked_by_user",
      });
      return sendSuccess(reply, {
        email_id: emailId,
        revoked: Number.isSafeInteger(revoked?.revoked) ? revoked.revoked : 0,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  return app;
}
