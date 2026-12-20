import { completeActionItem } from "../../../services/action-item-service.js";
import { getDb, initSchema } from "../../../db/index.js";
import { getDashboard, getEmail, getThread, listEmails, listThreads, getTodaySummary, getTodayWorkAlerts, setTriageState, setEmailsTriageState, setEmailReadState, setEmailsReadState } from "../services/email-query.js";
import { getAttachmentImage, proxyCoremailImage } from "../services/image-proxy.js";
import {
  overrideClassification,
  resetClassification,
  listClassificationSuggestions,
  acceptClassificationSuggestion,
  rejectClassificationSuggestion,
} from "../../../services/classification-service.js";
import { requireSameOriginMutation } from "../request-security.js";
import { getSystemStatus } from "../services/status-service.js";
import { normalizeSearchKeyword } from "../../../services/search-query.js";
import {
  getTodayFocus as defaultGetTodayFocus,
  getWaitingCandidates as defaultGetWaitingCandidates,
  findOpenSituationMatch as defaultFindOpenSituationMatch,
} from "../../../services/today-focus.js";
import { newPublicId } from "../../../workspace/ids.js";

const IMAGE_STATUS_BY_CODE = {
  IMAGE_NOT_AVAILABLE: 404,
  ATTACHMENT_NOT_FOUND: 404,
  ATTACHMENT_MISSING: 404,
  ATTACHMENT_NOT_EXTRACTED: 409,
  OUTSIDE_ROOT: 403,
  INVALID_ATTACHMENT_SELECTOR: 400,
};

function sendImageError(reply, error, fallback = 404) {
  const code = error?.code || "IMAGE_ERROR";
  const safeMessage = {
    IMAGE_NOT_AVAILABLE: "Inline image is not available locally",
    ATTACHMENT_NOT_FOUND: "Attachment not found",
    ATTACHMENT_MISSING: "Attachment file is missing",
    ATTACHMENT_NOT_EXTRACTED: "Attachment has not been extracted locally",
    OUTSIDE_ROOT: "Attachment is outside approved local roots",
    INVALID_ATTACHMENT_SELECTOR: "Invalid attachment selector",
  }[code] || "Unable to read local image";
  return reply.code(IMAGE_STATUS_BY_CODE[error?.code] || fallback).send({
    code,
    message: safeMessage,
  });
}

export function suggestionErrorResponse(error) {
  if (error?.statusCode === 404 && error?.code === "NOT_FOUND") {
    return {
      statusCode: 404,
      body: { code: "NOT_FOUND", message: "Suggestion not found" },
    };
  }

  if (error?.statusCode === 409 && error?.code === "SUGGESTION_NOT_REALIZABLE") {
    return {
      statusCode: 409,
      body: {
        code: "SUGGESTION_NOT_REALIZABLE",
        message: "该建议已无法按当前规则实现，已被标记为失效。",
      },
    };
  }

  return {
    statusCode: 500,
    body: { code: "SUGGESTION_ERROR", message: "采纳规则失败，请稍后重试。" },
  };
}

function parseThreadQuery(query) {
  const direction = query.direction || "inbound";
  const level = query.level || null;
  const readStatus = query.read_status || "all";
  const triageState = query.triage_state || "all";
  const sort = query.sort || "latest";
  const page = query.page === undefined ? 1 : Number(query.page);
  const limit = query.limit === undefined ? 30 : Number(query.limit);
  if (!["inbound", "outbound"].includes(direction)) return null;
  if (level !== null && !["P0", "P1", "P2"].includes(level)) return null;
  if (!["all", "read", "unread"].includes(readStatus)) return null;
  if (!["all", "open", "handled", "snoozed"].includes(triageState)) return null;
  if (!["latest", "attention"].includes(sort)) return null;
  if (!Number.isSafeInteger(page) || page < 1) return null;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) return null;
  return {
    direction,
    level,
    read_status: readStatus === "all" ? null : readStatus,
    triage_state: triageState === "all" ? null : triageState,
    sort,
    keyword: normalizeSearchKeyword(query.keyword),
    page,
    limit,
  };
}

const TODAY_QUERY_FIELDS = new Set(["as_of", "timezone"]);
const TODAY_INPUT_ERROR_MESSAGES = Object.freeze({
  SITUATION_TODAY_INPUT_INVALID: "Situation Today input is invalid",
  AS_OF_INVALID: "as_of must be a valid ISO-8601 timestamp",
  TIMEZONE_INVALID: "timezone must be a valid IANA timezone",
});

function parseTodayQuery(query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { error: { code: "INVALID_QUERY", message: "Today query is invalid" } };
  }

  const options = {};
  for (const key of Object.keys(query)) {
    if (!TODAY_QUERY_FIELDS.has(key)) {
      return { error: { code: "INVALID_QUERY", message: "Today query contains an unknown parameter" } };
    }
    if (Array.isArray(query[key])) {
      return { error: { code: "INVALID_QUERY", message: "Today query does not allow duplicate parameters" } };
    }
    if (typeof query[key] !== "string") {
      return { error: { code: "INVALID_QUERY", message: "Today query parameter values must be strings" } };
    }
    options[key] = query[key];
  }
  return { options };
}

function sendTodayServiceError(reply, error) {
  const code = error?.code;
  if (Object.hasOwn(TODAY_INPUT_ERROR_MESSAGES, code)) {
    return reply.code(400).send({ code, message: TODAY_INPUT_ERROR_MESSAGES[code] });
  }
  return reply.code(500).send({ code: "SITUATION_TODAY_ERROR", message: "Unable to load Situation Today" });
}

const FOCUS_QUERY_FIELDS = new Set(["section", "page_size", "offset", "snapshot_version"]);
const VALID_SECTIONS = new Set(["today", "upcoming", "review", "waiting", "tracking"]);

function parseFocusQuery(query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { error: { code: "INVALID_QUERY", message: "Focus query is invalid" } };
  }
  for (const key of Object.keys(query)) {
    if (!FOCUS_QUERY_FIELDS.has(key)) {
      return { error: { code: "INVALID_QUERY", message: `Unknown query parameter: ${key}` } };
    }
    if (Array.isArray(query[key])) {
      return { error: { code: "INVALID_QUERY", message: `Duplicate query parameter: ${key}` } };
    }
  }

  const section = query.section ?? "today";
  if (!VALID_SECTIONS.has(section)) {
    return { error: { code: "INVALID_QUERY", message: "section must be today, upcoming, review, waiting, or tracking" } };
  }

  let pageSize = 20;
  if (query.page_size !== undefined) {
    const parsed = Number(query.page_size);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) {
      return { error: { code: "INVALID_QUERY", message: "page_size must be an integer between 1 and 50" } };
    }
    pageSize = parsed;
  }

  let offset = 0;
  if (query.offset !== undefined) {
    const parsed = Number(query.offset);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { error: { code: "INVALID_QUERY", message: "offset must be a non-negative integer" } };
    }
    offset = parsed;
  }

  const snapshotVersion = query.snapshot_version !== undefined ? String(query.snapshot_version) : undefined;

  return {
    options: {
      section,
      page_size: pageSize,
      offset,
      snapshot_version: snapshotVersion,
    },
  };
}

const WAITING_CANDIDATES_QUERY_FIELDS = new Set(["limit", "as_of"]);

function parseWaitingCandidatesQuery(query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { error: { code: "INVALID_QUERY", message: "Waiting candidates query is invalid" } };
  }
  for (const key of Object.keys(query)) {
    if (!WAITING_CANDIDATES_QUERY_FIELDS.has(key)) {
      return { error: { code: "INVALID_QUERY", message: `Unknown query parameter: ${key}` } };
    }
    if (Array.isArray(query[key])) {
      return { error: { code: "INVALID_QUERY", message: `Duplicate query parameter: ${key}` } };
    }
  }
  let limit = 20;
  if (query.limit !== undefined) {
    if (typeof query.limit !== "string" || query.limit.trim() === "") {
      return { error: { code: "INVALID_QUERY", message: "limit must be an integer between 1 and 50" } };
    }
    const parsed = Number(query.limit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) {
      return { error: { code: "INVALID_QUERY", message: "limit must be an integer between 1 and 50" } };
    }
    limit = parsed;
  }
  let asOf;
  if (query.as_of !== undefined) {
    if (typeof query.as_of !== "string") {
      return { error: { code: "INVALID_QUERY", message: "as_of must be a valid timestamp" } };
    }
    const trimmed = query.as_of.trim();
    if (trimmed) {
      if (!Number.isFinite(Date.parse(trimmed))) {
        return { error: { code: "INVALID_QUERY", message: "as_of must be a valid timestamp" } };
      }
      asOf = trimmed;
    }
  }
  return { options: { limit, asOf } };
}

export async function mailRoutes(app, {
  db: providedDb,
  attachmentRoots,
  attachmentRoot,
  priorityRuleStore,
  situationTodayService,
  todayFocusService,
} = {}) {
  const db = providedDb || getDb();
  initSchema(db);
  app.get("/api/dashboard", (request, reply) => reply.header("Cache-Control", "no-store").send(getDashboard(db)));
  app.get("/api/today", async (request, reply) => {
    const parsedQuery = parseTodayQuery(request.query);
    if (parsedQuery.error) return reply.code(400).send(parsedQuery.error);

    let situations;
    try {
      situations = await situationTodayService.list(parsedQuery.options);
    } catch (error) {
      return sendTodayServiceError(reply, error);
    }

    return {
      ...getTodaySummary(db, { systemStatus: getSystemStatus({ db }) }),
      situations,
    };
  });
  app.get("/api/today/work-summary", (request, reply) => {
    const pending = db.prepare(`
      SELECT COUNT(*) AS n
      FROM action_items ai
      JOIN emails e ON e.id = ai.email_id
      LEFT JOIN email_triage et ON et.email_id = e.id
      WHERE ai.status = 'pending'
        AND COALESCE(et.state, '') != 'spam'
    `).get().n;
    // Audit events record task completion; triage's updated_at records the current email state.
    // Both are SQLite UTC datetime, evaluated here in the app's Asia/Shanghai timezone.
    const completed = db.prepare(`
      SELECT COUNT(*) AS n FROM action_items ai
      WHERE ai.status = 'done' AND EXISTS (
        SELECT 1 FROM action_item_events ev
        WHERE ev.action_item_id = ai.id AND ev.event_type = 'complete'
          AND date(ev.created_at, '+8 hours') = date('now', '+8 hours')
      )
    `).get().n;
    const handled = db.prepare("SELECT COUNT(*) AS n FROM email_triage WHERE state = 'handled' AND date(updated_at, '+8 hours') = date('now', '+8 hours')").get().n;

    const alerts = getTodayWorkAlerts(db);
    let unverifiedHumanCount = 0;
    let unverifiedAgentSentCount = 0;
    let failedAgentDraftCount = 0;
    try {
      const hasCompose = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_compose_sessions'").get();
      if (hasCompose) {
        unverifiedHumanCount = Number(
          db.prepare("SELECT COUNT(*) AS cnt FROM human_compose_sessions WHERE status IN ('sent_unverified', 'failed')").get()?.cnt || 0,
        );
      }
    } catch {
      unverifiedHumanCount = 0;
    }
    try {
      const hasDrafts = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mail_drafts'").get();
      if (hasDrafts) {
        unverifiedAgentSentCount = Number(
          db.prepare("SELECT COUNT(*) AS cnt FROM mail_drafts WHERE status = 'sent_unverified'").get()?.cnt || 0,
        );
        failedAgentDraftCount = Number(
          db.prepare("SELECT COUNT(*) AS cnt FROM mail_drafts WHERE status = 'failed'").get()?.cnt || 0,
        );
      }
    } catch {
      unverifiedAgentSentCount = 0;
      failedAgentDraftCount = 0;
    }

    const systemStatus = getSystemStatus({ db });
    const sessionComponent = systemStatus?.components?.find((c) => c.id === "session" || c.state === "needs_action");
    const sessionNeedsAction = systemStatus?.overall === "needs_action" || sessionComponent?.state === "needs_action";

    return reply.header("Cache-Control", "no-store").send({
      pending_actions_total: pending,
      completed_actions_today: completed,
      handled_mails_today: handled,
      awaiting_drafts_count: alerts.awaiting_drafts_count,
      unverified_deliveries_count: unverifiedHumanCount + unverifiedAgentSentCount + failedAgentDraftCount,
      unverified_target: unverifiedHumanCount > 0 ? "personal" : (unverifiedAgentSentCount > 0 ? "done" : (failedAgentDraftCount > 0 ? "draft" : null)),
      failed_jobs_count: alerts.failed_jobs_count,
      session_needs_action: Boolean(sessionNeedsAction),
      session_message: sessionNeedsAction ? (sessionComponent?.message || "邮件会话需要重新认证") : null,
      latest_report: alerts.latest_report,
    });
  });
  app.get("/api/today/situation-match", (request, reply) => {
    const query = request.query || {};
    if (typeof query !== "object" || Array.isArray(query)) {
      return reply.code(400).header("Cache-Control", "no-store").send({
        code: "INVALID_QUERY",
        message: "Invalid situation-match query",
      });
    }
    for (const key of Object.keys(query)) {
      if (key !== "email_id" && key !== "thread_id") {
        return reply.code(400).header("Cache-Control", "no-store").send({
          code: "INVALID_QUERY",
          message: `Unknown query parameter: ${key}`,
        });
      }
      if (Array.isArray(query[key])) {
        return reply.code(400).header("Cache-Control", "no-store").send({
          code: "INVALID_QUERY",
          message: `Duplicate query parameter: ${key}`,
        });
      }
    }
    const emailIds = [];
    if (query.email_id !== undefined && String(query.email_id).trim() !== "") {
      for (const token of String(query.email_id).split(",")) {
        const trimmed = token.trim();
        if (!trimmed) continue;
        const parsed = Number(trimmed);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          return reply.code(400).header("Cache-Control", "no-store").send({
            code: "INVALID_QUERY",
            message: "email_id must contain positive integers",
          });
        }
        emailIds.push(parsed);
      }
    }
    const threadIds = [];
    if (query.thread_id !== undefined && String(query.thread_id).trim() !== "") {
      for (const token of String(query.thread_id).split(",")) {
        const trimmed = token.trim();
        if (trimmed) threadIds.push(trimmed);
      }
    }
    try {
      const findMatch = todayFocusService?.findOpenSituationMatch || defaultFindOpenSituationMatch;
      const result = findMatch(db, { emailIds, threadIds });
      return reply.code(200).header("Cache-Control", "no-store").send(result);
    } catch (error) {
      return reply.code(error?.statusCode || 500).header("Cache-Control", "no-store").send({
        code: error?.code || "TODAY_SITUATION_MATCH_ERROR",
        message: error?.message || "Unable to match situation",
      });
    }
  });
  app.get("/api/today/waiting-candidates", (request, reply) => {
    const parsedQuery = parseWaitingCandidatesQuery(request.query);
    if (parsedQuery.error) {
      return reply.code(400).header("Cache-Control", "no-store").send(parsedQuery.error);
    }
    try {
      const getCandidates = todayFocusService?.getWaitingCandidates || defaultGetWaitingCandidates;
      const result = getCandidates(db, parsedQuery.options);
      return reply.code(200).header("Cache-Control", "no-store").send(result);
    } catch (error) {
      return reply.code(error?.statusCode || 500).header("Cache-Control", "no-store").send({
        code: error?.code || "TODAY_WAITING_CANDIDATES_ERROR",
        message: error?.message || "Unable to load waiting candidates",
      });
    }
  });
  app.get("/api/today/focus", async (request, reply) => {
    const parsedQuery = parseFocusQuery(request.query);
    if (parsedQuery.error) {
      return reply.code(400).header("Cache-Control", "no-store").send(parsedQuery.error);
    }

    try {
      const getFocus = todayFocusService?.getTodayFocus || defaultGetTodayFocus;
      const result = await getFocus(db, parsedQuery.options);
      return reply.code(200).header("Cache-Control", "no-store").send(result);
    } catch (error) {
      if (error?.code === "TODAY_SNAPSHOT_CHANGED") {
        return reply.code(409).header("Cache-Control", "no-store").send({
          code: "TODAY_SNAPSHOT_CHANGED",
          message: error.message || "Today snapshot has changed",
          details: error.details,
        });
      }
      return reply.code(error?.statusCode || 500).header("Cache-Control", "no-store").send({
        code: error?.code || "TODAY_FOCUS_ERROR",
        message: error?.message || "Unable to load today focus",
      });
    }
  });
  app.get("/api/emails", (request, reply) => {
    try {
      return reply.header("Cache-Control", "no-store").send(listEmails(db, request.query));
    } catch (error) {
      if (["INVALID_SEARCH_QUERY", "INVALID_DATE_FILTER", "INVALID_SENDER_FILTER", "INVALID_CONTACT_FILTER"].includes(error?.code)) {
        const requestId = newPublicId("req");
        return reply
          .code(400)
          .header("Cache-Control", "no-store")
          .header("X-Request-Id", requestId)
          .send({ code: error.code, message: error.message, request_id: requestId, retryable: false });
      }
      throw error;
    }
  });
  app.patch("/api/emails/:id/triage", async (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return reply.code(400).send({ code: "INVALID_ID", message: "Email ID must be a positive integer" });
    }
    const body = request.body || {};
    try {
      const selected = body.complete_actions;
      if (selected !== undefined && (!Array.isArray(selected) || selected.length > 100 || body.state !== "handled")) {
        return reply.code(400).send({ code: "INVALID_ACTION_SELECTION", message: "Only handled mail may complete selected actions (maximum 100)" });
      }
      const completed = [];
      const triage = db.transaction(() => {
        const ids = new Set();
        for (const item of selected || []) {
          const actionId = Number(item?.id);
          if (!Number.isSafeInteger(actionId) || actionId < 1 || ids.has(actionId)) {
            const error = new Error("Invalid or duplicate action selection");
            error.code = "INVALID_ACTION_SELECTION";
            error.statusCode = 400;
            throw error;
          }
          ids.add(actionId);
          const owner = db.prepare("SELECT email_id FROM action_items WHERE id = ?").get(actionId);
          if (!owner || owner.email_id !== id) {
            const error = new Error("Selected action does not belong to this email");
            error.code = "INVALID_ACTION_SELECTION";
            error.statusCode = 400;
            throw error;
          }
        }
        const next = setTriageState(db, {
          emailId: id,
          state: body.state,
          snoozedUntil: body.snoozed_until,
          version: body.version ?? 0,
        });
        for (const item of selected || []) {
          const result = completeActionItem(db, item.id, {
            version: item.version,
            syncLinkedTask: false,
            actor: "mail_triage",
          });
          completed.push({ id: result.actionItem.id, version: result.actionItem.version, feishu: result.feishu });
        }
        const relatedPendingCount = db.prepare(
          "SELECT COUNT(*) AS count FROM action_items WHERE email_id = ? AND status = 'pending'",
        ).get(id).count;
        return { next, relatedPendingCount };
      })();
      return { success: true, triage: triage.next, completed_actions: completed, related_pending_count: triage.relatedPendingCount };
    } catch (err) {
      return reply.code(err.statusCode || 500).send({
        code: err.code || "TRIAGE_ERROR",
        message: err.message,
        details: err.code === "VERSION_CONFLICT" ? { current_version: err.details?.current_version } : undefined,
      });
    }
  });
  app.patch("/api/emails/:id/read", async (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return reply.code(400).send({ code: "INVALID_ID", message: "Email ID must be a positive integer" });
    }
    const body = request.body || {};
    const isRead = body.is_read === undefined ? 1 : body.is_read;
    try {
      const result = setEmailReadState(db, id, isRead);
      return { success: true, ...result };
    } catch (err) {
      return reply.code(err.statusCode || 500).send({
        code: err.code || "READ_STATE_ERROR",
        message: err.message,
      });
    }
  });
  app.patch("/api/emails/read", async (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const body = request.body || {};
    try {
      const result = setEmailsReadState(db, body.email_ids, body.is_read === undefined ? 1 : body.is_read);
      return { success: true, ...result };
    } catch (err) {
      return reply.code(err.statusCode || 500).send({
        code: err.code || "READ_STATE_ERROR",
        message: err.message,
        details: err.details,
      });
    }
  });
  app.patch("/api/emails/triage", async (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const body = request.body || {};
    try {
      const result = setEmailsTriageState(db, body.email_ids, body.state);
      return { success: true, ...result };
    } catch (err) {
      return reply.code(err.statusCode || 500).send({
        code: err.code || "TRIAGE_ERROR",
        message: err.message,
        details: err.details,
      });
    }
  });
  app.get("/api/threads", (request, reply) => {
    let filters;
    try {
      filters = parseThreadQuery(request.query);
    } catch (error) {
      if (error?.code === "INVALID_SEARCH_QUERY") {
        return reply.code(400).send({ code: error.code, message: error.message });
      }
      throw error;
    }
    if (!filters) return reply.code(400).send({ code: "INVALID_QUERY", message: "Invalid thread query" });
    return listThreads(db, filters);
  });
  app.get("/api/emails/:id", (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(400).send({ code: "INVALID_ID", message: "Email ID must be a positive integer" });
    const result = getEmail(db, id, { roots: attachmentRoots, root: attachmentRoot });
    return result || reply.code(404).send({ code: "NOT_FOUND", message: "Email not found" });
  });
  app.get("/api/emails/:id/thread", (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(400).send({ code: "INVALID_ID", message: "Email ID must be a positive integer" });
    const result = getThread(db, id);
    return result || reply.code(404).send({ code: "NOT_FOUND", message: "Thread not found" });
  });
  app.get("/api/emails/by-mid/:mid", (request, reply) => {
    const mid = String(request.params.mid || "").trim();
    if (!mid) return reply.code(400).send({ code: "INVALID_MID", message: "Mid is required" });
    const raw = mid;
    const bare = raw.replace(/^\d+:/, "");
    const row = db.prepare(`
      SELECT id, subject, from_name, from_addr, date, thread_id, text_body
        FROM emails
       WHERE api_mid = ?
          OR api_mid = ?
          OR (instr(api_mid, ':') > 0 AND substr(api_mid, instr(api_mid, ':') + 1) = ?)
       ORDER BY id ASC
       LIMIT 1
    `).get(raw, bare, bare);
    if (!row) {
      return reply.code(404).send({ code: "NOT_FOUND", message: "Email not found" });
    }
    return {
      id: row.id,
      subject: row.subject,
      from_name: row.from_name,
      from_addr: row.from_addr,
      date: row.date,
      thread_id: row.thread_id || null,
      snippet: row.text_body ? row.text_body.slice(0, 300) : "",
      text_body: row.text_body ? row.text_body.slice(0, 2000) : "",
    };
  });

  // Classification override & reset
  app.post("/api/emails/:id/classification/override", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(400).send({ code: "INVALID_ID", message: "Email ID must be a positive integer" });
    const body = request.body || {};
    try {
      const res = overrideClassification(db, {
        emailId: id,
        level: body.level,
        reason: body.reason,
        store: priorityRuleStore,
      });
      return res;
    } catch (err) {
      return reply.code(err.statusCode || 500).send({
        code: err.code || "CLASSIFICATION_ERROR",
        message: err.message,
      });
    }
  });

  app.post("/api/emails/:id/classification/reset", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(400).send({ code: "INVALID_ID", message: "Email ID must be a positive integer" });
    try {
      const res = resetClassification(db, { emailId: id });
      return res;
    } catch (err) {
      return reply.code(err.statusCode || 500).send({
        code: err.code || "CLASSIFICATION_ERROR",
        message: err.message,
      });
    }
  });

  // Classification suggestions
  app.get("/api/classification-suggestions", (request) => {
    const status = request.query?.status || "pending";
    const suggestions = listClassificationSuggestions(db, { status, store: priorityRuleStore });
    return { suggestions };
  });

  app.post("/api/classification-suggestions/:id/accept", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(400).send({ code: "INVALID_ID", message: "Suggestion ID must be a positive integer" });
    try {
      const res = acceptClassificationSuggestion(db, id, { store: priorityRuleStore });
      return res;
    } catch (err) {
      const response = suggestionErrorResponse(err);
      return reply.code(response.statusCode).send(response.body);
    }
  });

  app.post("/api/classification-suggestions/:id/reject", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(400).send({ code: "INVALID_ID", message: "Suggestion ID must be a positive integer" });
    try {
      const res = rejectClassificationSuggestion(db, id);
      return res;
    } catch (err) {
      return reply.code(err.statusCode || 500).send({
        code: err.code || "SUGGESTION_ERROR",
        message: err.message,
      });
    }
  });

  // Attachment image service (CID / inline parts)
  app.get("/api/emails/:id/attachments/:attId/image", async (request, reply) => {
    const id = Number(request.params.id);
    const { attId } = request.params;
    if (!Number.isSafeInteger(id) || id < 1 || !attId) {
      return reply.code(400).send({ code: "INVALID_PARAMS", message: "Invalid email ID or attachment ID" });
    }
    try {
      const { buffer, contentType } = await getAttachmentImage(db, id, attId);
      reply.header("x-content-type-options", "nosniff");
      return reply.type(contentType).send(buffer);
    } catch (err) {
      reply.header("x-content-type-options", "nosniff");
      return sendImageError(reply, err);
    }
  });

  app.get("/api/emails/:id/cid/:cid/image", async (request, reply) => {
    const id = Number(request.params.id);
    const { cid } = request.params;
    if (!Number.isSafeInteger(id) || id < 1 || !cid) {
      return reply.code(400).send({ code: "INVALID_PARAMS", message: "Invalid email ID or CID" });
    }
    try {
      const { buffer, contentType } = await getAttachmentImage(db, id, cid);
      reply.header("x-content-type-options", "nosniff");
      return reply.type(contentType).send(buffer);
    } catch (err) {
      reply.header("x-content-type-options", "nosniff");
      return sendImageError(reply, err);
    }
  });

  // Loopback Coremail Webmail image proxy (cache-miss fetches side-effect)
  app.get("/api/proxy/image", async (request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    const url = request.query.url;
    if (!url) return reply.code(400).send({ code: "MISSING_URL", message: "Query param 'url' is required" });
    try {
      const { buffer, contentType } = await proxyCoremailImage(url, db, request.query.emailId === undefined ? {} : { emailId: request.query.emailId });
      reply.type(contentType);
      reply.header("x-content-type-options", "nosniff");
      return reply.send(buffer);
    } catch (err) {
      return sendImageError(reply, err, 404);
    }
  });
}
