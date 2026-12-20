import { newPublicId } from "../../../workspace/ids.js";
import { WorkspaceError } from "../../../workspace/errors.js";
import { isContactEmail, normalizeContactEmail } from "../../../services/contact-bindings.js";
import { recommendLocalContactsDetailed, searchLocalContactsDetailed } from "../../../services/contact-directory.js";

const QUERY_FIELDS = new Set(["query", "limit", "context"]);
const MAX_CONTEXT_EMAILS = 20;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

function routeError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function sendError(reply, error) {
  const value = error instanceof WorkspaceError
    ? error
    : routeError("CONTACT_INTERNAL_ERROR", "Contact search failed", 500, undefined, true);
  const requestId = newPublicId("req");
  return reply
    .code(value.status || 500)
    .header("Cache-Control", "no-store")
    .header("X-Request-Id", requestId)
    .send(value.toPublic(requestId));
}

function sameOriginRead(request) {
  const fetchSite = request.headers["sec-fetch-site"];
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return origin === `http://${request.headers.host}` && ["127.0.0.1", "::1"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function parseQuery(query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    throw routeError("CONTACT_QUERY_INVALID", "Contact query is invalid");
  }
  const unknown = Object.keys(query).filter((field) => !QUERY_FIELDS.has(field));
  if (unknown.length > 0) {
    throw routeError("CONTACT_QUERY_INVALID", "Contact query contains unsupported fields", 400, { fields: unknown });
  }
  if (Array.isArray(query.query) || Array.isArray(query.limit) || (query.context !== undefined && typeof query.context !== "string")) {
    throw routeError("CONTACT_QUERY_INVALID", "Contact query does not allow duplicate parameters");
  }
  const value = typeof query.query === "string" ? query.query.trim() : "";
  if (value.length > 100 || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw routeError("CONTACT_QUERY_INVALID", "Contact query is invalid");
  }
  const limit = query.limit === undefined ? 20 : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
    throw routeError("CONTACT_QUERY_INVALID", "Contact result limit must be between 1 and 20");
  }
  const rawContext = typeof query.context === "string" ? query.context : "";
  if (rawContext.length > 2000 || CONTROL_CHARACTER_PATTERN.test(rawContext)) {
    throw routeError("CONTACT_QUERY_INVALID", "Contact context parameter is invalid");
  }
  const contextEmails = [];
  const seenContext = new Set();
  for (const part of rawContext.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const normalized = normalizeContactEmail(trimmed);
    if (!isContactEmail(normalized)) {
      throw routeError("CONTACT_QUERY_INVALID", "Contact context contains invalid email address");
    }
    if (seenContext.has(normalized)) continue;
    seenContext.add(normalized);
    contextEmails.push(normalized);
    if (contextEmails.length > MAX_CONTEXT_EMAILS) {
      throw routeError("CONTACT_QUERY_INVALID", "Contact context allows at most 20 email addresses");
    }
  }
  return { query: value, limit, contextEmails };
}

export async function contactRoutes(app, { db, sessionService, userEmail } = {}) {
  if (!db) throw new TypeError("Contact routes require db");
  if (!sessionService || typeof sessionService.validateHost !== "function" || typeof sessionService.authenticate !== "function") {
    throw new TypeError("Contact routes require sessionService");
  }

  app.addHook("onRequest", async (request, reply) => {
    try {
      const hostResult = sessionService.validateHost(request.headers.host);
      if (!hostResult?.ok) return sendError(reply, routeError("INVALID_HOST", "Request host is not an actual local listener", 403));
      const session = sessionService.authenticate(request);
      if (!session?.ok) return sendError(reply, routeError("LOCAL_SESSION_REQUIRED", "A valid local session is required", 401));
      if (!sameOriginRead(request)) return sendError(reply, routeError("SAME_ORIGIN_REQUIRED", "Contact search requires a local same-origin request", 403));
      request.contactSession = session;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/contacts", async (request, reply) => {
    try {
      const parsed = parseQuery(request.query);
      const userOptions = userEmail !== undefined ? { userEmail } : {};
      const detailed = parsed.query
        ? searchLocalContactsDetailed(db, parsed.query, {
            limit: parsed.limit,
            contextEmails: parsed.contextEmails,
            ...userOptions,
          })
        : recommendLocalContactsDetailed(db, {
            limit: parsed.limit,
            contextEmails: parsed.contextEmails,
            ...userOptions,
          });
      return reply
        .header("Cache-Control", "no-store")
        .send({
          schema_version: 1,
          query: parsed.query,
          candidates: detailed.candidates,
          total: detailed.candidates.length,
          ...(detailed.selfDept ? { self_dept: detailed.selfDept } : {}),
          ...(detailed.frequentEmails.length > 0 ? { frequent_emails: detailed.frequentEmails } : {}),
          ...(detailed.boundEmails.length > 0 ? { bound_emails: detailed.boundEmails } : {}),
          ...(detailed.cooccurringEmails.length > 0 ? { cooccurring_emails: detailed.cooccurringEmails } : {}),
          request_id: newPublicId("req"),
        });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
