import { PROMPT_MAX_BYTES, SOURCE_KINDS } from "../services/agent-runtime/constants.js";
import {
  assertEmptyQuery,
  assertPlainObjectWithAllowedKeys,
  assertQueryAllowedKeys,
  createRequireAgentRouteSecurity,
  invalidAgentRequest,
  normalizeEmptyBodyPreValidation,
  parseNonNegativeDecimalInt,
  parsePositiveDecimalInt,
  registerAgentPluginParsersAndErrors,
  sendAgentSuccess,
} from "./agents.js";

const VALID_SOURCE_KINDS = new Set(SOURCE_KINDS);
const VALID_PERMISSION_DECISIONS = new Set(["allow_once", "allow_session", "deny"]);

const CREATE_RUN_BODY_KEYS = new Set(["clientRequestId", "providerId", "sourceKind", "prompt", "meta"]);
const CREATE_RUN_META_KEYS = new Set(["emailId", "emailIds", "threadId", "attachmentId", "title"]);
const LIST_RUNS_QUERY_KEYS = new Set([
  "emailId",
  "threadId",
  "threadIdNull",
  "attachmentId",
  "sourceKind",
  "limit",
  "cursor",
]);
const GET_RUN_QUERY_KEYS = new Set(["afterSeq", "eventLimit"]);
const STREAM_RUN_QUERY_KEYS = new Set(["afterSeq"]);
const CREATE_MESSAGE_BODY_KEYS = new Set(["clientRequestId", "prompt"]);
const PERMISSION_BODY_KEYS = new Set(["decision"]);
const EMPTY_KEYS = new Set();

const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

function validateClientRequestId(value) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 128) {
    throw invalidAgentRequest("clientRequestId must be a non-empty string (<= 128 chars)");
  }
  return value;
}

function validatePrompt(value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidAgentRequest("prompt must be a non-empty string");
  }
  if (Buffer.byteLength(value, "utf8") > PROMPT_MAX_BYTES) {
    throw invalidAgentRequest(`prompt exceeds maximum allowed size of ${PROMPT_MAX_BYTES} bytes`);
  }
  return value;
}

function validateCreateRunMeta(rawMeta) {
  if (rawMeta === undefined) return undefined;
  const meta = assertPlainObjectWithAllowedKeys(rawMeta, CREATE_RUN_META_KEYS, "meta");
  const validated = {};

  if (Object.hasOwn(meta, "emailId")) {
    if (!Number.isSafeInteger(meta.emailId) || meta.emailId <= 0) {
      throw invalidAgentRequest("meta.emailId must be a positive integer");
    }
    validated.emailId = meta.emailId;
  }

  if (Object.hasOwn(meta, "emailIds")) {
    if (
      !Array.isArray(meta.emailIds)
      || !meta.emailIds.every((id) => Number.isSafeInteger(id) && id > 0)
    ) {
      throw invalidAgentRequest("meta.emailIds must be an array of positive integers");
    }
    validated.emailIds = meta.emailIds;
  }

  if (Object.hasOwn(meta, "threadId")) {
    if (typeof meta.threadId !== "string" || meta.threadId.trim().length === 0) {
      throw invalidAgentRequest("meta.threadId must be a non-empty string");
    }
    validated.threadId = meta.threadId;
  }

  if (Object.hasOwn(meta, "attachmentId")) {
    if (!Number.isSafeInteger(meta.attachmentId) || meta.attachmentId <= 0) {
      throw invalidAgentRequest("meta.attachmentId must be a positive integer");
    }
    validated.attachmentId = meta.attachmentId;
  }

  if (Object.hasOwn(meta, "title")) {
    if (typeof meta.title !== "string") {
      throw invalidAgentRequest("meta.title must be a string");
    }
    validated.title = meta.title;
  }

  return validated;
}

function formatSseFrame({ event, id, data }) {
  const payload = JSON.stringify(data);
  if (id !== null && id !== undefined) {
    return `id: ${id}\nevent: ${event}\ndata: ${payload}\n\n`;
  }
  return `event: ${event}\ndata: ${payload}\n\n`;
}

export async function agentRunsRoutes(app, {
  agentRuntimeManager,
  sessionService = null,
  localApiToken = null,
  expectedDesktopCookie = null,
  streamHeartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
} = {}) {
  if (!agentRuntimeManager) {
    throw new TypeError("agentRunsRoutes requires agentRuntimeManager");
  }

  registerAgentPluginParsersAndErrors(app);

  const requireAgentRouteSecurity = createRequireAgentRouteSecurity({
    sessionService,
    localApiToken,
    expectedDesktopCookie,
  });
  app.addHook("onRequest", requireAgentRouteSecurity);

  const activeStreamClosers = new Set();
  app.addHook("preClose", async () => {
    for (const closeStream of [...activeStreamClosers]) {
      closeStream();
    }
  });

  // 5. POST /api/agent-runs
  app.post("/api/agent-runs", async (request, reply) => {
    assertEmptyQuery(request.query);
    const body = assertPlainObjectWithAllowedKeys(request.body, CREATE_RUN_BODY_KEYS, "Create run request body");

    const clientRequestId = validateClientRequestId(body.clientRequestId);
    let providerId;
    if (Object.hasOwn(body, "providerId")) {
      if (typeof body.providerId !== "string" || body.providerId.trim().length === 0) {
        throw invalidAgentRequest("providerId must be a non-empty string");
      }
      providerId = body.providerId;
    }

    if (typeof body.sourceKind !== "string" || !VALID_SOURCE_KINDS.has(body.sourceKind)) {
      throw invalidAgentRequest("sourceKind must be a valid SourceKind");
    }
    const prompt = validatePrompt(body.prompt);
    const meta = Object.hasOwn(body, "meta") ? validateCreateRunMeta(body.meta) : undefined;

    const result = await agentRuntimeManager.createRun({
      clientRequestId,
      ...(providerId !== undefined ? { providerId } : {}),
      sourceKind: body.sourceKind,
      prompt,
      ...(meta !== undefined ? { meta } : {}),
    });

    const statusCode = result.deduplicated ? 200 : 201;
    return sendAgentSuccess(reply, {
      run: result.run,
      turn: result.turn,
      deduplicated: Boolean(result.deduplicated),
    }, statusCode);
  });

  // 6. GET /api/agent-runs
  app.get("/api/agent-runs", async (request, reply) => {
    const query = assertQueryAllowedKeys(request.query, LIST_RUNS_QUERY_KEYS);
    const parsed = {};

    if (Object.hasOwn(query, "emailId")) {
      parsed.emailId = parsePositiveDecimalInt(query.emailId, "emailId");
    }

    if (Object.hasOwn(query, "threadId")) {
      if (typeof query.threadId !== "string" || query.threadId.length === 0) {
        throw invalidAgentRequest("threadId must be a non-empty string");
      }
      parsed.threadId = query.threadId;
    }

    if (Object.hasOwn(query, "threadIdNull")) {
      if (query.threadIdNull !== "0" && query.threadIdNull !== "1") {
        throw invalidAgentRequest("threadIdNull must be '0' or '1'");
      }
      parsed.threadIdNull = query.threadIdNull;
    }

    if (parsed.threadIdNull === "1" && parsed.threadId !== undefined) {
      throw invalidAgentRequest("threadId and threadIdNull=1 are mutually exclusive");
    }

    if (Object.hasOwn(query, "attachmentId")) {
      parsed.attachmentId = parsePositiveDecimalInt(query.attachmentId, "attachmentId");
    }

    if (Object.hasOwn(query, "sourceKind")) {
      if (typeof query.sourceKind !== "string" || !VALID_SOURCE_KINDS.has(query.sourceKind)) {
        throw invalidAgentRequest("sourceKind must be a valid SourceKind");
      }
      parsed.sourceKind = query.sourceKind;
    }

    if (Object.hasOwn(query, "limit")) {
      parsed.limit = parsePositiveDecimalInt(query.limit, "limit", { min: 1, max: 50 });
    }

    if (Object.hasOwn(query, "cursor")) {
      if (typeof query.cursor !== "string" || query.cursor.length === 0) {
        throw invalidAgentRequest("cursor must be a non-empty string");
      }
      parsed.cursor = query.cursor;
    }

    const result = agentRuntimeManager.listRuns(parsed);
    return sendAgentSuccess(reply, result, 200);
  });

  // 7. GET /api/agent-runs/:runId
  app.get("/api/agent-runs/:runId", async (request, reply) => {
    const query = assertQueryAllowedKeys(request.query, GET_RUN_QUERY_KEYS);
    const parsed = {};

    if (Object.hasOwn(query, "afterSeq")) {
      parsed.afterSeq = parseNonNegativeDecimalInt(query.afterSeq, "afterSeq");
    }

    if (Object.hasOwn(query, "eventLimit")) {
      parsed.eventLimit = parsePositiveDecimalInt(query.eventLimit, "eventLimit", { min: 1, max: 500 });
    }

    const result = agentRuntimeManager.getRunDetail(request.params.runId, parsed);
    return sendAgentSuccess(reply, result, 200);
  });

  // 8. GET /api/agent-runs/:runId/stream (SSE via reply.hijack())
  app.get("/api/agent-runs/:runId/stream", async (request, reply) => {
    const query = assertQueryAllowedKeys(request.query, STREAM_RUN_QUERY_KEYS);

    const hasLastEventId = Object.hasOwn(request.headers, "last-event-id");
    const hasAfterSeq = Object.hasOwn(query, "afterSeq");

    let afterSeqFromQuery = null;
    if (hasAfterSeq) {
      afterSeqFromQuery = parseNonNegativeDecimalInt(query.afterSeq, "afterSeq");
    }

    let cursor = 0;
    if (hasLastEventId) {
      const rawLastEventId = request.headers["last-event-id"];
      cursor = parseNonNegativeDecimalInt(
        Array.isArray(rawLastEventId) ? rawLastEventId[0] : rawLastEventId,
        "Last-Event-ID",
      );
    } else if (afterSeqFromQuery !== null) {
      cursor = afterSeqFromQuery;
    }

    const raw = reply.raw;
    let hijacked = false;
    let cleaned = false;
    let heartbeatTimer = null;
    let unsubscribe = null;
    const closeStream = () => cleanup({ endStream: true });

    function cleanup({ endStream = false } = {}) {
      if (cleaned) return;
      cleaned = true;
      activeStreamClosers.delete(closeStream);
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      request.raw.off?.("close", onDisconnect);
      raw.off?.("close", onDisconnect);
      if (typeof unsubscribe === "function") {
        const fn = unsubscribe;
        unsubscribe = null;
        try {
          fn();
        } catch {
          // Ignore cleanup errors.
        }
      }
      if (endStream && hijacked && !raw.destroyed && !raw.writableEnded) {
        try {
          raw.end();
        } catch {
          // Ignore write-after-end errors.
        }
      }
    }

    function onDisconnect() {
      cleanup({ endStream: false });
    }

    function ensureHijacked() {
      if (hijacked) return;
      hijacked = true;
      activeStreamClosers.add(closeStream);
      reply.hijack();
      raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      raw.flushHeaders?.();
      request.raw.on("close", onDisconnect);
      raw.on("close", onDisconnect);
      if (streamHeartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (cleaned || raw.destroyed || raw.writableEnded) {
            cleanup({ endStream: false });
            return;
          }
          try {
            raw.write(": heartbeat\n\n");
          } catch {
            cleanup({ endStream: false });
          }
        }, streamHeartbeatMs);
        heartbeatTimer.unref?.();
      }
    }

    // `subscribeRunStream` validates run existence and fetches missed events
    // BEFORE invoking `onEvent` synchronously with the initial `snapshot` frame;
    // so missing runs or DB read errors throw cleanly before `reply.hijack()` is called.
    try {
      unsubscribe = agentRuntimeManager.subscribeRunStream(request.params.runId, {
        afterSeq: cursor,
        onEvent(frame) {
          if (cleaned) return;
          ensureHijacked();
          if (raw.destroyed || raw.writableEnded) {
            cleanup({ endStream: false });
            return;
          }
          try {
            raw.write(formatSseFrame(frame));
          } catch {
            cleanup({ endStream: false });
          }
        },
        onClose() {
          cleanup({ endStream: true });
        },
      });
    } catch (error) {
      cleanup({ endStream: true });
      if (hijacked) {
        return reply;
      }
      throw error;
    }

    if (cleaned) {
      if (typeof unsubscribe === "function") {
        const fn = unsubscribe;
        unsubscribe = null;
        try {
          fn();
        } catch {
          // Ignore cleanup errors.
        }
      }
    } else if (request.raw.destroyed || raw.destroyed || raw.writableEnded) {
      cleanup({ endStream: false });
    }

    return reply;
  });

  // 9. POST /api/agent-runs/:runId/messages
  app.post("/api/agent-runs/:runId/messages", async (request, reply) => {
    assertEmptyQuery(request.query);
    const body = assertPlainObjectWithAllowedKeys(request.body, CREATE_MESSAGE_BODY_KEYS, "Follow-up message body");

    const clientRequestId = validateClientRequestId(body.clientRequestId);
    const prompt = validatePrompt(body.prompt);

    const result = await agentRuntimeManager.continueRun(request.params.runId, {
      clientRequestId,
      prompt,
    });

    const statusCode = result.deduplicated ? 200 : 201;
    return sendAgentSuccess(reply, {
      run: result.run,
      turn: result.turn,
      sessionReset: Boolean(result.sessionReset),
      deduplicated: Boolean(result.deduplicated),
    }, statusCode);
  });

  // 10. POST /api/agent-runs/:runId/permissions/:reqId
  app.post("/api/agent-runs/:runId/permissions/:reqId", async (request, reply) => {
    assertEmptyQuery(request.query);
    const body = assertPlainObjectWithAllowedKeys(request.body, PERMISSION_BODY_KEYS, "Permission decision body");

    if (typeof body.decision !== "string" || !VALID_PERMISSION_DECISIONS.has(body.decision)) {
      throw invalidAgentRequest("decision must be 'allow_once', 'allow_session', or 'deny'");
    }

    const result = agentRuntimeManager.resolvePermission(
      request.params.runId,
      request.params.reqId,
      body.decision,
    );
    return sendAgentSuccess(reply, result, 200);
  });

  // 11. POST /api/agent-runs/:runId/cancel
  app.post("/api/agent-runs/:runId/cancel", {
    preValidation: normalizeEmptyBodyPreValidation,
  }, async (request, reply) => {
    assertEmptyQuery(request.query);
    assertPlainObjectWithAllowedKeys(request.body, EMPTY_KEYS, "Cancel run request body");

    const result = await agentRuntimeManager.cancelRun(request.params.runId, {
      cancelledBy: "user",
    });
    return sendAgentSuccess(reply, result, 200);
  });
}
