import { join } from "node:path";
import { contentDigest } from "../cli/agent-result.js";
import { execLarkCli, FEISHU_AS, FEISHU_CHAT_ID, FEISHU_USER_ID } from "../constants.js";
import { paths } from "../paths.js";
import { cstDateFromTimestamp, cstDateStr } from "../util.js";
import { createOperationService } from "../knowledge/operations.js";
import { legacyDailyDateFromRun, readOptionalDailyJson, workflowDateFromRun } from "./daily-workflow-state.js";
import { readPipelineCursor, readPipelineRun } from "./pipeline-cursor.js";

const NOTIFICATION = {
  scope_id: "local",
  principal_id: "local_user",
  kind: "delivery",
};
const PATROL_CARD = "patrol:feishu_card";
const LEGACY_DAILY_CARD = "legacy-daily:feishu_card";
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,200}$/;

export function notificationRuntimeNow() {
  const injected = process.env.NODE_ENV === "test" ? process.env.ZYMAIL_TEST_NOW : "";
  const value = injected ? new Date(injected) : new Date();
  if (Number.isNaN(value.getTime())) throw new Error("Invalid notification runtime timestamp");
  return value;
}

function lookupNotification(db, runId, action) {
  return db.prepare(
    "SELECT * FROM workspace_operations WHERE scope_id=? AND principal_id=? AND kind=? AND action=? AND request_key=?",
  ).get(NOTIFICATION.scope_id, NOTIFICATION.principal_id, NOTIFICATION.kind, action, runId);
}

function notificationReceipt(row) {
  if (!row) return { state: "not_attempted" };
  if (row.status !== "succeeded") return { state: "unknown" };
  const receipt = JSON.parse(row.response_json || "null");
  if (!receipt || !PROVIDER_ID.test(receipt.message_id || "")) return { state: "unconfirmable" };
  return { state: "sent_unverified", message_id: receipt.message_id };
}

export function patrolNotificationReceipt(db, runId) {
  return notificationReceipt(lookupNotification(db, runId, PATROL_CARD));
}

function notificationTarget() {
  if (!FEISHU_USER_ID) return null;
  const as = FEISHU_AS === "bot" ? "bot" : "user";
  const chat = as === "bot" && FEISHU_CHAT_ID;
  return { as, type: chat ? "chat" : "user", id: chat || FEISHU_USER_ID };
}

function larkData(args, options = {}) {
  const response = JSON.parse(execLarkCli(args, { timeout: 30_000, maxBuffer: 1024 * 1024, ...options }));
  if (response?.ok === false || (response?.code !== undefined && response.code !== 0)) {
    throw new Error("Feishu did not return a successful response");
  }
  return response?.data;
}

function readPatrolRun(db, runId) {
  const run = readPipelineRun(db, runId);
  if (run?.pipeline !== "patrol") {
    throw Object.assign(new Error("Patrol run was not found"), { code: "PATROL_RUN_NOT_FOUND" });
  }
  return run;
}

function claimRunNotification(db, { runId, action, target, cardHash, requestFields, authorize, operations }) {
  // Serialize claims and commit the attempt before crossing the provider boundary.
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = lookupNotification(db, runId, action);
    let claim;
    if (existing) {
      const request = JSON.parse(existing.request_json);
      if (request.card_hash !== cardHash) {
        throw Object.assign(new Error("The run already has a different card; reconcile the original run"), {
          code: action === PATROL_CARD ? "FEISHU_PATROL_CARD_CONFLICT" : "FEISHU_DAILY_CARD_CONFLICT",
        });
      }
      claim = { receipt: notificationReceipt(existing) };
    } else {
      const withheld = authorize();
      if (withheld) claim = { receipt: withheld };
      else if (!target) claim = { receipt: { state: "skipped_not_configured" } };
      else {
        const { operation } = operations.begin({
          ...NOTIFICATION, action, request_key: runId, target_id: runId,
          request: { run_id: runId, target, card_hash: cardHash, ...requestFields },
        });
        claim = { lease: operations.claimLease(operation.operation_id) };
      }
    }
    db.exec("COMMIT");
    return claim;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

export function sendPatrolNotification(db, { run_id: runId, counts, card }) {
  return submitRunNotification(db, { runId, action: PATROL_CARD, card, authorize: () => {
    const run = readPatrolRun(db, runId);
    if (cstDateFromTimestamp(run.createdAt) !== cstDateStr(notificationRuntimeNow())) {
      throw Object.assign(new Error("A historical patrol run can only be finished locally or reconciled"), {
        code: "FEISHU_PATROL_RUN_EXPIRED",
      });
    }
    if (run.status !== "ready" || readPipelineCursor(db, "patrol").last_run_id !== runId
      || run.inputCount === 0 || counts?.total !== run.inputCount) {
      throw Object.assign(new Error("A nonempty ready patrol run with matching card counts is required"), {
        code: "FEISHU_PATROL_RUN_NOT_READY",
      });
    }
  } });
}

export function legacyDailyNotificationReceipt(db, runId, { priorAttempt = false } = {}) {
  const existing = lookupNotification(db, runId, LEGACY_DAILY_CARD);
  return existing ? notificationReceipt(existing) : { state: priorAttempt ? "unconfirmable" : "not_attempted" };
}

function originalLegacyReportDate(runId) {
  const namedDate = legacyDailyDateFromRun(runId);
  if (namedDate) return namedDate;
  for (const file of [join(paths.obsidianOut, ".briefing-snapshot.json"), paths.agentBrief]) {
    const briefing = readOptionalDailyJson(file);
    if (briefing?.pipeline === "daily" && briefing.run_id === runId && briefing.meta?.date) return briefing.meta.date;
  }
  return null;
}

export function sendLegacyDailyNotification(db, { runId, reportDate, priorAttempt, card }) {
  const run = readPipelineRun(db, runId);
  const runDate = legacyDailyDateFromRun(runId) || cstDateFromTimestamp(run?.createdAt);
  const boundDate = reportDate ?? originalLegacyReportDate(runId);
  const receipt = submitRunNotification(db, { runId, action: LEGACY_DAILY_CARD, card, requestFields: { report_date: boundDate },
    authorize: () => {
      const currentRun = readPipelineRun(db, runId);
      if (currentRun?.pipeline !== "daily" || workflowDateFromRun(runId) || runDate !== boundDate
        || boundDate !== cstDateStr(notificationRuntimeNow()) || !["ready", "completed"].includes(currentRun.status)) {
        throw Object.assign(new Error("A same-day legacy daily run is required for new notification"), {
          code: "FEISHU_DAILY_RUN_NOT_READY",
        });
      }
      return (priorAttempt ?? hasLegacyDeploymentStarted(db, runId)) || currentRun.status === "completed"
        ? { state: "unconfirmable" } : null;
    },
  });
  return { ...receipt, pipeline: "daily", ...(boundDate ? { report_date: boundDate } : {}) };
}

function submitRunNotification(db, { runId, action, card, requestFields, authorize }) {
  const target = notificationTarget();
  const operations = createOperationService({ db, maxAttempts: 1 });
  const claim = claimRunNotification(db, { runId, action, target, cardHash: contentDigest(card), requestFields, authorize, operations });

  if (!claim.lease) return { ...claim.receipt, submitted: false };
  const { operation_id: operationId, lease_token: leaseToken } = claim.lease;
  let data;
  try {
    const idempotencyKey = contentDigest([action === PATROL_CARD ? "patrol-feishu" : "legacy-daily-feishu", runId, target]).slice(0, 40);
    const targetFlag = target.type === "chat" ? "--chat-id" : "--user-id";
    data = larkData([
      "im", "+messages-send", "--as", target.as, targetFlag, target.id,
      "--msg-type", "interactive", "--content", "-", "--idempotency-key", idempotencyKey,
    ], { input: JSON.stringify(card) });
  } catch {
    operations.fail(operationId, leaseToken, { code: "UNKNOWN_EXTERNAL_EFFECT", effect_state: "unknown" });
    return { state: "unknown", submitted: true };
  }
  const messageId = data?.message_id ?? data?.message?.message_id;
  const receipt = typeof messageId === "string" && PROVIDER_ID.test(messageId)
    ? { state: "sent_unverified", message_id: messageId }
    : { state: "unconfirmable" };
  operations.succeed(operationId, leaseToken, { result: receipt });
  return { ...receipt, submitted: true };
}

export function reconcilePipelineNotification(db, runId) {
  const run = readPipelineRun(db, runId);
  const patrol = run?.pipeline === "patrol";
  if (!patrol && (run?.pipeline !== "daily" || workflowDateFromRun(runId))) {
    throw Object.assign(new Error("Patrol or legacy daily run was not found"), { code: "FEISHU_RUN_NOT_FOUND" });
  }
  const row = lookupNotification(db, runId, patrol ? PATROL_CARD : LEGACY_DAILY_CARD);
  const request = row ? JSON.parse(row.request_json) : null;
  const receipt = patrol ? notificationReceipt(row) : legacyDailyNotificationReceipt(db, runId, {
    priorAttempt: run.status === "completed" || hasLegacyDeploymentStarted(db, runId),
  });
  const reportDate = patrol ? null : request?.report_date || legacyDailyDateFromRun(runId) || cstDateFromTimestamp(run.createdAt);
  const identity = { pipeline: run.pipeline, ...(reportDate ? { report_date: reportDate } : {}) };
  if (!receipt.message_id) {
    return {
      ...receipt, ...identity,
      state: receipt.state === "unknown" ? "unconfirmable" : receipt.state,
      read_back: false,
    };
  }

  const { target } = request;
  let confirmed = false;
  try {
    const data = larkData([
      "im", "+messages-mget", "--as", target.as, "--message-ids", receipt.message_id, "--no-reactions",
    ]);
    const messages = data?.items ?? data?.messages;
    confirmed = Array.isArray(messages) && messages.some(message => message?.message_id === receipt.message_id
      && (target.type !== "chat" || message.chat_id === target.id));
  } catch {
    // An inaccessible or missing provider record leaves the original receipt intact.
  }
  return { ...receipt, ...identity, state: confirmed ? "confirmed" : receipt.state, read_back: true };
}

export function hasLegacyDeploymentStarted(db, runId) {
  return Boolean(db.prepare(`
    SELECT 1 FROM pipeline_run_events WHERE run_id=? AND event_name='deploy_started'
    UNION ALL
    SELECT 1 FROM workspace_operations WHERE kind='delivery' AND action='delivery:daily' AND target_id=?
    LIMIT 1
  `).get(runId, runId));
}

/**
 * Sanitize markdown for Feishu lark_md fields.
 * lark_md supports: **bold**, *italic*, ~~strike~~, <font>, [link](), \n
 * lark_md does NOT support: # headers, ``` fences, > blockquotes, --- hr, | tables |
 */
function sanitizeMdText(text) {
  if (!text || typeof text !== "string") return text;
  return text
    .replace(/^#{1,6}\s+(.+)$/gm, "**$1**")
    .replace(/^[-*_]{3,}\s*$/gm, "━━━━━━━━━━━━━━━━━━")
    .replace(/```[\w]*\n?/g, "")
    .replace(/^>\s?/gm, "")
    .replace(/^\|(.+)\|$/gm, (_, row) => row.split("|").map(c => c.trim()).filter(Boolean).join(" · "));
}

export function sanitizeLarkMd(obj) {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) return obj.forEach(sanitizeLarkMd);
  if (obj.tag === "lark_md" && typeof obj.content === "string") {
    obj.content = sanitizeMdText(obj.content);
  }
  for (const v of Object.values(obj)) sanitizeLarkMd(v);
}
