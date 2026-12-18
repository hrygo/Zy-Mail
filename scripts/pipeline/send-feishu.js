/**
 * Feishu message sender via lark-cli.
 * Modes: --card <json> | --file <md> | --text <msg> | --reconcile <run-id>
 *
 * --card mode auto-sanitizes lark_md content: converts ## headers to **bold**,
 * strips code fences, etc. so interactive cards always render cleanly.
 *
 * When --agent-json (or ZYMAIL_AGENT_JSON=1) is active, stdout contains one
 * command-result-v1 envelope. Patrol submissions are recorded before transport.
 * Reconcile reads the original patrol or legacy daily provider receipt.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { execLarkCli, FEISHU_USER_ID, FEISHU_AS, FEISHU_CHAT_ID } from "../../src/constants.js";
import { paths } from "../../src/paths.js";
import { getDb, closeDb } from "../../src/db/index.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { assertContract } from "../../src/contracts/index.js";
import { parseStrictArgs } from "../../src/operations/args.js";
import { reconcilePipelineNotification, sanitizeLarkMd, sendLegacyDailyNotification, sendPatrolNotification } from "../../src/services/patrol-notification.js";
import { createAgentResult, errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";

const rawArgs = process.argv.slice(2);
const AGENT_JSON = rawArgs.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const args = rawArgs.filter((arg) => arg !== "--agent-json");
const OPTIONS = { "--card": {}, "--file": {}, "--text": {}, "--reconcile": { maxLength: 200 } };
const USAGE = "Usage: send-feishu.js --card <file> | --file <file> | --text <msg> | --reconcile <run-id>";
const NOTIFICATION_RESULTS = {
  sent_unverified: ["sent_unverified", "FEISHU_SENT_UNVERIFIED", "Feishu accepted the notification; readback has not confirmed it"],
  confirmed: ["ready", "FEISHU_DELIVERY_CONFIRMED", "Original notification was read back from Feishu"],
  unknown: ["needs_user_action", "FEISHU_DELIVERY_UNKNOWN", "Notification submission outcome is unknown; no retry was sent"],
  unconfirmable: ["needs_user_action", "FEISHU_DELIVERY_UNCONFIRMABLE", "The original attempt has no readable Feishu message ID"],
  not_attempted: ["ready", "FEISHU_DELIVERY_NOT_ATTEMPTED", "The run has no recorded notification attempt"],
  skipped_not_configured: ["ready", "FEISHU_SKIPPED_NOT_CONFIGURED", "Feishu is not configured; notification skipped"],
};

function log(...values) {
  (AGENT_JSON ? console.error : console.log)(...values);
}

function commandError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause?.retryable !== undefined) error.retryable = cause.retryable;
  return error;
}

function agentFailure(error, data = {}, sideEffects = { localRead: true }) {
  return errorAgentResult({
    command: "send-feishu",
    error,
    data,
    sideEffects,
  });
}

function agentSuccess({ code, message, data = {}, nextAction = null, sideEffects = {} }) {
  return createAgentResult({
    command: "send-feishu",
    status: "sent_unverified",
    code,
    message,
    data,
    nextAction,
    sideEffects,
    retryable: false,
  });
}

function send(sendArgs) {
  try {
    const identityArgs = FEISHU_AS === "bot"
      ? ["--as", "bot", ...(FEISHU_CHAT_ID ? ["--chat-id", FEISHU_CHAT_ID] : ["--user-id", FEISHU_USER_ID])]
      : ["--as", "user", "--user-id", FEISHU_USER_ID];
    execLarkCli(["im", "+messages-send", ...identityArgs, ...sendArgs], { timeout: 30000 });
    log("OK — Feishu message sent");
    return { ok: true };
  } catch (error) {
    log("Send failed:", (error.stderr || error.message || "").slice(0, 300));
    try { writeFileSync(paths.feishuPending, sendArgs.join(" "), "utf-8"); } catch {}
    return { ok: false, error };
  }
}

function parseCard(cardPathArg) {
  if (!cardPathArg) throw commandError("INVALID_ARGUMENT", "Card path is required");
  const cardPath = resolve(cardPathArg);
  if (!existsSync(cardPath)) throw commandError("CARD_NOT_FOUND", `Card file not found: ${cardPath}`);
  let raw = readFileSync(cardPath, "utf-8");
  // Strip UTF-8 BOM if present.
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    const parseError = commandError("INVALID_CARD_JSON", `Invalid card JSON: ${error.message}`);
    const pos = Number(error.message.match(/position\s+(\d+)/)?.[1]);
    if (pos && pos < raw.length) {
      const start = Math.max(0, pos - 40);
      const end = Math.min(raw.length, pos + 40);
      parseError.near = `...${JSON.stringify(raw.slice(start, end))}...`;
    }
    throw parseError;
  }

  let identity = null;
  if (payload?.schema_version === 2 && payload?.source === "agent-analysis") {
    if (!["patrol", "daily"].includes(payload.pipeline)
      || typeof payload.run_id !== "string"
      || !payload.run_id
      || !payload.card
      || typeof payload.card !== "object"
      || Array.isArray(payload.card)) {
      throw commandError("INVALID_AGENT_CARD", "Invalid Agent card envelope: pipeline, run_id and card are required");
    }
    if (payload.pipeline === "patrol") assertContract("feishu-envelope-v2", payload);
    identity = {
      pipeline: payload.pipeline,
      run_id: payload.run_id,
      ...(payload.counts && typeof payload.counts === "object" ? { counts: payload.counts } : {}),
    };
    payload = payload.card;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw commandError("INVALID_CARD", "Card JSON must be an object");
  }
  return { card: payload, identity, path: cardPath };
}

function resultForSendFailure(error, { mode: sendMode, identity = null }) {
  return agentFailure(
    commandError("FEISHU_SEND_FAILED", error?.message || "Feishu send failed", error),
    {
      mode: sendMode,
      ...(identity || {}),
    },
    { localRead: true, externalNotification: true },
  );
}

function notificationOutcome(mode, runId, receipt, extra = {}) {
  const [status, code, message] = NOTIFICATION_RESULTS[receipt.state];
  log(message);
  if (!AGENT_JSON) return { exitCode: status === "needs_user_action" ? 10 : 0 };
  const { message_id: messageId } = receipt;
  const nextAction = messageId && receipt.state === "sent_unverified"
    ? { code: "VERIFY_FEISHU_DELIVERY", args: { run_id: runId }, message_id: messageId }
    : null;
  return {
    result: createAgentResult({
      command: "send-feishu",
      status,
      code,
      message,
      data: {
        mode, pipeline: receipt.pipeline ?? "patrol", run_id: runId, notification_state: receipt.state, ...extra,
        ...(receipt.report_date ? { report_date: receipt.report_date } : {}),
        ...(messageId ? { message_id: messageId } : {}),
      },
      nextAction,
      sideEffects: {
        localRead: true,
        localWrite: receipt.submitted === true,
        externalNotification: receipt.submitted === true,
        remoteRead: receipt.read_back === true,
      },
      retryable: false,
    }),
    exitCode: status === "needs_user_action" ? 10 : 0,
  };
}

function run() {
  let mode = null;
  try {
    const { values, provided } = parseStrictArgs(args, { options: OPTIONS });
    if (provided.size !== 1) throw commandError("INVALID_ARGUMENT", USAGE);
    [mode] = provided;
    const value = values[mode];

    if (mode === "--reconcile") {
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw commandError("INVALID_ARGUMENT", "--reconcile requires a patrol or legacy daily run ID");
      const db = openReadOnlyDb();
      try {
        return notificationOutcome(mode, value, reconcilePipelineNotification(db, value));
      } finally {
        db.close();
      }
    }

    const parsed = mode === "--card" ? parseCard(value) : null;
    if (parsed?.identity) {
      const { run_id: runId, pipeline, counts } = parsed.identity;
      sanitizeLarkMd(parsed.card);
      const db = getDb(undefined, { requireCurrentSchema: true });
      try {
        const receipt = pipeline === "patrol"
          ? sendPatrolNotification(db, { ...parsed.identity, card: parsed.card })
          : sendLegacyDailyNotification(db, { runId, card: parsed.card });
        return notificationOutcome(mode, runId, receipt, { path: parsed.path, counts });
      } finally {
        closeDb();
      }
    }

    if (!FEISHU_USER_ID) {
      log("[send-feishu] Feishu not configured — skipping. Set user.feishu_open_id in ~/.zymail/config.toml");
      if (AGENT_JSON) {
        return {
          result: createAgentResult({
            command: "send-feishu",
            code: "FEISHU_SKIPPED_NOT_CONFIGURED",
            message: "Feishu is not configured; notification skipped",
            data: { mode },
            sideEffects: { localRead: true },
            retryable: false,
          }),
          exitCode: 0,
        };
      }
      return { exitCode: 0 };
    }

    if (mode === "--card") {
      sanitizeLarkMd(parsed.card);
      const sent = send(["--msg-type", "interactive", "--content", JSON.stringify(parsed.card)]);
      if (!sent.ok) {
        if (AGENT_JSON) return { result: resultForSendFailure(sent.error, { mode, identity: parsed.identity }), exitCode: 1 };
        return { exitCode: 1 };
      }
      if (AGENT_JSON) {
        return {
          result: agentSuccess({
            code: "FEISHU_SENT_UNVERIFIED",
            message: "Feishu accepted the message; delivery readback is unavailable",
            data: { mode, path: parsed.path, ...(parsed.identity || {}) },
            sideEffects: { localRead: true, externalNotification: true },
          }),
          exitCode: 0,
        };
      }
      return { exitCode: 0 };
    }

    if (mode === "--file") {
      if (!value) throw commandError("INVALID_ARGUMENT", "Markdown file path is required");
      const path = resolve(value);
      const raw = readFileSync(path, "utf-8");
      const content = raw.length > 3900 ? raw.slice(0, 3850) + "\n...(truncated)" : raw;
      const sent = send(["--markdown", content]);
      if (!sent.ok) {
        if (AGENT_JSON) return { result: resultForSendFailure(sent.error, { mode }), exitCode: 1 };
        return { exitCode: 1 };
      }
      if (AGENT_JSON) {
        return {
          result: agentSuccess({
            code: "FEISHU_SENT_UNVERIFIED",
            message: "Feishu accepted the markdown; delivery readback is unavailable",
            data: { mode, path },
            sideEffects: { localRead: true, externalNotification: true },
          }),
          exitCode: 0,
        };
      }
      return { exitCode: 0 };
    }

    if (mode === "--text") {
      const sent = send(["--text", value]);
      if (!sent.ok) {
        if (AGENT_JSON) return { result: resultForSendFailure(sent.error, { mode }), exitCode: 1 };
        return { exitCode: 1 };
      }
      if (AGENT_JSON) {
        return {
          result: agentSuccess({
            code: "FEISHU_SENT_UNVERIFIED",
            message: "Feishu accepted the text; delivery readback is unavailable",
            data: { mode },
            sideEffects: { localRead: true, externalNotification: true },
          }),
          exitCode: 0,
        };
      }
      return { exitCode: 0 };
    }

    throw commandError("INVALID_ARGUMENT", `Unknown mode: ${mode}`);
  } catch (error) {
    if (AGENT_JSON) return { result: agentFailure(error, { mode }), exitCode: 1 };
    console.error(error.message || error);
    if (error.near) console.error(`  near: ${error.near}`);
    return { exitCode: 1 };
  }
}

const outcome = run();
if (AGENT_JSON) writeAgentResult(outcome.result, { exitCode: outcome.exitCode });
else process.exitCode = outcome.exitCode;
