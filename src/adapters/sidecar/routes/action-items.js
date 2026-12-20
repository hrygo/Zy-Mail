import { getDb, initSchema } from "../../../db/index.js";
import {
  completeActionItem,
  createActionItem,
  updateActionItem,
  deleteActionItem,
  listActionItems,
} from "../../../services/action-item-service.js";
import { requireSameOriginMutation } from "../request-security.js";

const STATUS_BY_CODE = {
  NOT_FOUND: 404,
  INVALID_TRANSITION: 400,
  VERSION_CONFLICT: 409,
  MISSING_VERSION: 400,
  INVALID_VERSION: 400,
  INVALID_ID: 400,
  INVALID_DESCRIPTION: 400,
  INVALID_STATUS: 400,
  INVALID_FILTER: 400,
  SITUATION_NOT_FOUND: 404,
  SITUATION_INACTIVE: 409,
  INVALID_DATE: 400,
  INVALID_TIMESTAMP: 400,
  INVALID_SITUATION_ID: 400,
  INVALID_TIMEZONE: 400,
  SITUATION_HAS_PENDING_ACTIONS: 409,
};

function publicActionItem(item) {
  if (!item) return item;
  const { feishu_task_id: _internal, ...safe } = item;
  return { ...safe, feishu_linked: Boolean(_internal) };
}

/**
 * Security boundary: conflict errors carry the current raw row in
 * `details.item` for local callers. HTTP responses must project it through
 * the same public shape as success responses so a 409 never exposes
 * internal fields such as feishu_task_id.
 */
function sanitizeErrorDetails(details) {
  if (!details || typeof details !== "object" || !("item" in details)) return details;
  return { ...details, item: publicActionItem(details.item) };
}

function parseId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function parseRepliedOnly(value) {
  if (value === undefined) return undefined;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  const error = new Error("Invalid replied filter");
  error.code = "INVALID_FILTER";
  error.statusCode = 400;
  throw error;
}

function sendError(reply, error) {
  const code = error?.code || "ACTION_ITEM_ERROR";
  return reply.code(error?.statusCode || STATUS_BY_CODE[code] || 400).send({
    code,
    message: error?.message || "Unable to process action item",
    details: sanitizeErrorDetails(error?.details),
  });
}

export async function actionItemRoutes(app, { db: providedDb } = {}) {
  const db = providedDb || getDb();
  initSchema(db);

  app.get("/api/action-items", (request, reply) => {
    try {
      const items = listActionItems(db, {
        status: request.query.status,
        priority: request.query.priority,
        emailId: request.query.email_id,
        sourceTriage: request.query.source_triage,
        repliedOnly: parseRepliedOnly(request.query.replied_only),
      }).map(publicActionItem);
      return { items };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/emails/:id/actions", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const emailId = parseId(request.params.id);
    if (!emailId) return reply.code(400).send({ code: "INVALID_ID", message: "Email ID must be a positive integer" });
    const body = request.body || {};
    try {
      const item = createActionItem(db, {
        emailId,
        description: body.description,
        deadline: body.deadline,
        priority: body.priority || "normal",
      });
      return { success: true, actionItem: publicActionItem(item) };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch("/api/action-items/:id", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const id = parseId(request.params.id);
    if (!id) return reply.code(400).send({ code: "INVALID_ID", message: "Action item ID must be a positive integer" });
    const body = request.body || {};
    try {
      const item = updateActionItem(db, id, {
        description: body.description,
        deadline: body.deadline,
        priority: body.priority,
        status: body.status,
        situation_id: body.situation_id,
        planned_for: body.planned_for,
        snoozed_until: body.snoozed_until,
        version: body.version ?? request.headers["if-match-version"],
      });
      return { success: true, actionItem: publicActionItem(item) };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.delete("/api/action-items/:id", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const id = parseId(request.params.id);
    if (!id) return reply.code(400).send({ code: "INVALID_ID", message: "Action item ID must be a positive integer" });
    const body = request.body || {};
    try {
      const res = deleteActionItem(db, id, {
        version: body.version ?? request.headers["if-match-version"],
      });
      return res;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/action-items/:id/complete", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const id = parseId(request.params.id);
    if (!id) return reply.code(400).send({ code: "INVALID_ID", message: "Action item ID must be a positive integer" });
    const body = request.body || {};
    try {
      const result = completeActionItem(db, id, {
        version: body.version ?? request.headers["if-match-version"],
        syncLinkedTask: false,
      });
      return { ...result, actionItem: publicActionItem(result.actionItem) };
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
