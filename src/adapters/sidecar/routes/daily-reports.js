import { readDailyScheduleConfig } from "../../../config.js";
import { getDb, initSchema } from "../../../db/index.js";
import { getAutomationVerification } from "../../../doctor/completion.js";
import {
  getHydratedDailyReport,
  listDailyReports,
  setDailyReportReviewed,
} from "../../../services/daily-report-store.js";
import { newPublicId } from "../../../workspace/ids.js";
import { isLoopbackOriginForHost, requireSameOriginMutation } from "../request-security.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PROVIDER_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u;
const MAILBOX_ADDRESS = /^([^\s@]+)@([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)$/u;

function mailboxHint(email) {
  const match = typeof email === "string" && email.trim().match(MAILBOX_ADDRESS);
  if (!match) return "未配置邮箱";
  const [, local, domain] = match;
  const [first, second] = local;
  const prefix = second && /^[\p{L}\p{N}]$/u.test(first) ? first : "";
  return `${prefix}***@${domain}`;
}

function scheduleError(reply, status, code, message) {
  const requestId = newPublicId("req");
  return reply.code(status).header("X-Request-Id", requestId).send({
    code,
    message,
    request_id: requestId,
    retryable: status >= 500,
  });
}

export async function dailyReportRoutes(app, { db: providedDb, sessionService } = {}) {
  const db = providedDb || getDb();
  initSchema(db);

  app.get("/api/daily-schedule/status", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Cross-Origin-Resource-Policy", "same-origin");
    const { host, origin } = request.headers;
    if (!sessionService.validateHost(host).ok) {
      return scheduleError(reply, 403, "INVALID_HOST", "Request host is not an actual local listener");
    }
    if (!sessionService.authenticate(request).ok) {
      return scheduleError(reply, 401, "LOCAL_SESSION_REQUIRED", "A valid local session is required");
    }
    if (!isLoopbackOriginForHost(origin, host)) {
      return scheduleError(reply, 403, "SAME_ORIGIN_REQUIRED", "Daily schedule status requires a local same-origin request");
    }
    try {
      const { automation, email } = await readDailyScheduleConfig();
      const { status, hasPlanHint, expired, verifiedAt } = getAutomationVerification(automation);
      const provider = status !== "disabled" && typeof automation.provider === "string"
        ? automation.provider.trim()
        : "";
      return reply.send({
        status,
        has_plan_hint: hasPlanHint,
        expired,
        provider: PROVIDER_NAME.test(provider) ? provider : null,
        verified_at: verifiedAt,
        mailbox_hint: mailboxHint(email),
      });
    } catch {
      return scheduleError(reply, 503, "DAILY_SCHEDULE_STATUS_UNAVAILABLE", "暂时无法读取日报设置结果");
    }
  });

  app.get("/api/daily-reports", (request, reply) => {
    const rawLimit = request.query?.limit;
    const limit = rawLimit === undefined ? 20 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      return reply.code(400).header("Cache-Control", "no-store").send({
        code: "INVALID_QUERY",
        message: "limit must be an integer between 1 and 50",
      });
    }
    const beforeDate = request.query?.before_date;
    if (beforeDate !== undefined && beforeDate !== "" && !DATE_RE.test(String(beforeDate))) {
      return reply.code(400).header("Cache-Control", "no-store").send({
        code: "INVALID_QUERY",
        message: "before_date must be YYYY-MM-DD",
      });
    }
    return reply.header("Cache-Control", "no-store").send(
      listDailyReports(db, {
        limit,
        beforeDate: beforeDate ? String(beforeDate) : null,
      }),
    );
  });

  app.get("/api/daily-reports/latest", (_request, reply) => {
    const report = getHydratedDailyReport(db, "latest");
    return reply.header("Cache-Control", "no-store").send({ report });
  });

  app.get("/api/daily-reports/:runId", (request, reply) => {
    const runId = String(request.params?.runId || "").trim();
    if (!runId || runId.length > 160 || /[/\\]/.test(runId)) {
      return reply.code(400).header("Cache-Control", "no-store").send({
        code: "INVALID_ID",
        message: "Invalid daily report run_id",
      });
    }
    const report = getHydratedDailyReport(db, runId);
    if (!report) {
      return reply.code(404).header("Cache-Control", "no-store").send({
        code: "DAILY_REPORT_NOT_FOUND",
        message: "未找到对应晨报",
      });
    }
    return reply.header("Cache-Control", "no-store").send({ report });
  });

  app.post("/api/daily-reports/:runId/review", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    const runId = String(request.params?.runId || "").trim();
    if (!runId || runId.length > 160 || /[/\\]/.test(runId)) {
      return reply.code(400).header("Cache-Control", "no-store").send({
        code: "INVALID_ID",
        message: "Invalid daily report run_id",
      });
    }
    const body = request.body || {};
    if (body.reviewed !== undefined && typeof body.reviewed !== "boolean") {
      return reply.code(400).header("Cache-Control", "no-store").send({
        code: "INVALID_INPUT",
        message: "reviewed must be a boolean",
      });
    }
    const reviewed = body.reviewed === undefined ? true : body.reviewed;
    const report = setDailyReportReviewed(db, runId, reviewed);
    if (!report) {
      return reply.code(404).header("Cache-Control", "no-store").send({
        code: "DAILY_REPORT_NOT_FOUND",
        message: "未找到对应晨报",
      });
    }
    return reply.header("Cache-Control", "no-store").send({ success: true, report });
  });
}
