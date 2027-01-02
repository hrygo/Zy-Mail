import { createHash, randomBytes } from "node:crypto";
import { WorkspaceError } from "../../../../domain/errors.js";

export const PROVIDER_PRIORITY = Object.freeze([
  "workbuddy",
  "codex",
  "claude",
  "antigravity",
  "opencode",
]);

export const VALID_PROVIDERS = Object.freeze(new Set(PROVIDER_PRIORITY));
export const VALID_TRANSPORTS = Object.freeze(new Set(["acp", "headless"]));
export const VALID_SOURCE_KINDS = Object.freeze(new Set([
  "email",
  "thread",
  "attachment",
  "all_attachments",
  "daily_schedule",
]));
export const ACTIVE_RUN_STATUSES = Object.freeze(new Set(["running", "waiting_permission"]));
export const TERMINAL_RUN_STATUSES = Object.freeze(new Set(["completed", "failed", "cancelled"]));
export const ALL_RUN_STATUSES = Object.freeze([
  "running",
  "waiting_permission",
  "completed",
  "failed",
  "cancelled",
]);

export const ENDPOINT_CREATE_RUN = "POST /api/agent-runs";
export const ENDPOINT_CREATE_MESSAGE = "POST /api/agent-runs/:runId/messages";

const ISO_UTC_24_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RUN_ID_RE = /^ar_[A-Za-z0-9_-]+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SQLITE_IN_CHUNK_SIZE = 400;

function queryLiveDraftIds(db, draftIds) {
  const liveSet = new Set();
  for (let i = 0; i < draftIds.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = draftIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(
      `SELECT draft_id FROM mail_drafts WHERE status <> 'cancelled' AND draft_id IN (${placeholders})`,
    ).all(...chunk);
    for (const r of rows) liveSet.add(r.draft_id);
  }
  return liveSet;
}

function queryLiveTodoIds(db, todoIds) {
  const liveSet = new Set();
  for (let i = 0; i < todoIds.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = todoIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(
      `SELECT id FROM action_items WHERE id IN (${placeholders})`,
    ).all(...chunk);
    for (const r of rows) liveSet.add(Number(r.id));
  }
  return liveSet;
}

function formatIsoUtc(now = null) {
  const date = now instanceof Date ? now : (now != null ? new Date(now) : new Date());
  if (Number.isNaN(date.getTime())) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid timestamp value", { status: 400 });
  }
  return date.toISOString();
}

export function generateRunId() {
  return `ar_${randomBytes(12).toString("hex")}`;
}

export function generateTurnId() {
  return `art_${randomBytes(12).toString("hex")}`;
}

function assertProviderId(providerId) {
  if (typeof providerId !== "string" || !VALID_PROVIDERS.has(providerId)) {
    throw new WorkspaceError("AGENT_PROVIDER_NOT_FOUND", `Unknown agent provider: ${String(providerId)}`, {
      status: 404,
    });
  }
}

function assertTransport(transport) {
  if (typeof transport !== "string" || !VALID_TRANSPORTS.has(transport)) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", `Invalid transport: ${String(transport)}`, {
      status: 400,
    });
  }
}

function providerRank(providerId) {
  const idx = PROVIDER_PRIORITY.indexOf(providerId);
  return idx === -1 ? PROVIDER_PRIORITY.length : idx;
}

function mapConnectionRow(row) {
  if (!row) return null;
  return {
    providerId: row.provider_id,
    enabled: row.enabled === 1,
    isDefault: row.is_default === 1,
    preferredTransport: row.preferred_transport,
    customBinaryPath: row.custom_binary_path ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseEmailIdsJson(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id) => Number.isInteger(id) && id > 0);
  } catch {
    return [];
  }
}

function normalizeArtifacts(obj) {
  const rawDrafts = Array.isArray(obj?.draftIds) ? obj.draftIds : [];
  const rawTodos = Array.isArray(obj?.todoIds) ? obj.todoIds : [];
  const draftIds = [...new Set(rawDrafts.filter((id) => typeof id === "string" && id.length > 0))].sort();
  const todoIds = [...new Set(rawTodos.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))]
    .sort((a, b) => a - b);
  return { draftIds, todoIds };
}

function parseArtifactsJson(raw) {
  if (!raw) return { draftIds: [], todoIds: [] };
  if (typeof raw === "object") return normalizeArtifacts(raw);
  try {
    return normalizeArtifacts(JSON.parse(raw));
  } catch {
    return { draftIds: [], todoIds: [] };
  }
}

function mapTurnRow(row) {
  if (!row) return null;
  let usage = null;
  if (row.usage_json != null) {
    try {
      usage = JSON.parse(row.usage_json);
    } catch {
      usage = null;
    }
  }
  return {
    turnId: row.turn_id,
    runId: row.run_id,
    turnIndex: row.turn_index,
    sessionReset: row.session_reset === 1,
    userPrompt: row.user_prompt,
    assistantMarkdown: row.assistant_markdown,
    status: row.status,
    stopReason: row.stop_reason ?? null,
    usage,
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? null,
  };
}

function mapEventRow(row) {
  return {
    seq: row.seq,
    runId: row.run_id,
    turnIndex: row.turn_index,
    eventType: row.event_type,
    payload: JSON.parse(row.payload_json),
    createdAt: row.created_at,
  };
}

/**
 * Compute canonical 6-tuple SHA-256 fingerprint per 04 §5.4 #1.
 *
 * - POST /api/agent-runs:
 *   ["POST /api/agent-runs", null, providerId ?? null, sourceKind,
 *    { attachmentId, emailId, emailIds, threadId, title }, prompt]
 * - POST /api/agent-runs/:runId/messages:
 *   ["POST /api/agent-runs/:runId/messages", runId, null, null, null, prompt]
 */
export function computeRequestFingerprint({
  endpointRouteTemplate,
  runId = null,
  providerId = null,
  sourceKind = null,
  meta = null,
  prompt,
}) {
  let canonicalTuple;
  if (endpointRouteTemplate === ENDPOINT_CREATE_RUN) {
    const canonicalMeta = {
      attachmentId: meta?.attachmentId ?? null,
      emailId: meta?.emailId ?? null,
      emailIds: meta?.emailIds ?? null,
      threadId: meta?.threadId ?? null,
      title: meta?.title ?? null,
    };
    canonicalTuple = [
      ENDPOINT_CREATE_RUN,
      null,
      providerId ?? null,
      sourceKind,
      canonicalMeta,
      prompt,
    ];
  } else if (endpointRouteTemplate === ENDPOINT_CREATE_MESSAGE) {
    canonicalTuple = [
      ENDPOINT_CREATE_MESSAGE,
      runId ?? null,
      null,
      null,
      null,
      prompt,
    ];
  } else {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", `Unsupported endpoint template: ${String(endpointRouteTemplate)}`, {
      status: 400,
    });
  }
  return createHash("sha256").update(JSON.stringify(canonicalTuple)).digest("hex");
}

export function encodeRunCursor({ createdAt, runId }) {
  return Buffer.from(JSON.stringify({ c: createdAt, id: runId }), "utf8").toString("base64url");
}

export function decodeRunCursor(cursor) {
  if (typeof cursor !== "string" || cursor.length === 0 || !BASE64URL_RE.test(cursor)) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid pagination cursor format", { status: 400 });
  }
  let raw;
  try {
    const buf = Buffer.from(cursor, "base64url");
    if (buf.toString("base64url") !== cursor) {
      throw new Error("Non-canonical base64url");
    }
    raw = buf.toString("utf8");
  } catch {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid pagination cursor encoding", { status: 400 });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid pagination cursor JSON", { status: 400 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid pagination cursor object", { status: 400 });
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !Object.hasOwn(parsed, "c") || !Object.hasOwn(parsed, "id")) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid pagination cursor keys", { status: 400 });
  }
  const { c, id } = parsed;
  if (typeof c !== "string" || !ISO_UTC_24_RE.test(c)) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid pagination cursor timestamp", { status: 400 });
  }
  const date = new Date(c);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== c) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid pagination cursor date", { status: 400 });
  }
  if (typeof id !== "string" || !RUN_ID_RE.test(id)) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid pagination cursor run_id", { status: 400 });
  }
  return { c, id };
}

export class RunStore {
  #db;
  #zymailHome;
  #attachmentRoot;
  #pendingFlushes = new Map();

  constructor({ db, zymailHome = null, attachmentRoot = null } = {}) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("RunStore requires an explicit SQLite db handle");
    }
    this.#db = db;
    this.#zymailHome = zymailHome;
    this.#attachmentRoot = attachmentRoot;
  }

  get db() {
    return this.#db;
  }

  get zymailHome() {
    return this.#zymailHome;
  }

  get attachmentRoot() {
    return this.#attachmentRoot;
  }

  #isRetryableSqliteBusyError(err) {
    const primaryErrCode = typeof err?.errcode === "number" ? (err.errcode & 0xff) : null;
    if (primaryErrCode === 5) return true; // SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT
    if (err?.code === "SQLITE_BUSY" || err?.code === "SQLITE_BUSY_SNAPSHOT") return true;
    if (
      err?.code === "ERR_SQLITE_ERROR"
      && /database (?:table )?is locked|snapshot/i.test(String(err?.message || ""))
    ) {
      return true;
    }
    return false;
  }

  #runWriteTransaction(fn) {
    const backoffs = [20, 40, 80, 160, 320];
    const tx = this.#db.transaction(fn);
    for (let attempt = 0; ; attempt += 1) {
      try {
        return tx();
      } catch (err) {
        if (attempt >= backoffs.length || !this.#isRetryableSqliteBusyError(err)) {
          throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, backoffs[attempt]);
      }
    }
  }

  computeRequestFingerprint(params) {
    return computeRequestFingerprint(params);
  }

  // ---------------------------------------------------------------------------
  // Connections (agent_connections)
  // ---------------------------------------------------------------------------

  listConnections() {
    const rows = this.#db.prepare("SELECT * FROM agent_connections").all();
    return rows
      .sort((a, b) => providerRank(a.provider_id) - providerRank(b.provider_id))
      .map(mapConnectionRow);
  }

  getConnection(providerId) {
    if (typeof providerId !== "string" || !VALID_PROVIDERS.has(providerId)) {
      return null;
    }
    const row = this.#db.prepare("SELECT * FROM agent_connections WHERE provider_id = ?").get(providerId);
    return mapConnectionRow(row);
  }

  getDefaultProviderId() {
    const row = this.#db.prepare(
      "SELECT provider_id FROM agent_connections WHERE is_default = 1 AND enabled = 1 LIMIT 1",
    ).get();
    return row ? row.provider_id : null;
  }

  upsertConnection({
    providerId,
    enabled = true,
    setAsDefault,
    preferredTransport = "acp",
    customBinaryPath,
    hasCustomBinaryPath,
    now = null,
  }) {
    assertProviderId(providerId);
    assertTransport(preferredTransport);
    const ts = formatIsoUtc(now);
    const enabledInt = enabled ? 1 : 0;

    return this.#runWriteTransaction(() => {
      const existing = this.#db.prepare(
        "SELECT * FROM agent_connections WHERE provider_id = ?",
      ).get(providerId);

      // 3-state customBinaryPath semantics (04 §5.4 #2):
      // - omitted (hasCustomBinaryPath === false || (hasCustomBinaryPath === undefined && customBinaryPath === undefined)) -> preserve existing
      // - null or "" -> clear to NULL
      // - non-empty string -> set to value
      const shouldUpdateBinaryPath = hasCustomBinaryPath === true
        || (hasCustomBinaryPath === undefined && customBinaryPath !== undefined);
      let nextCustomBinaryPath;
      if (shouldUpdateBinaryPath) {
        nextCustomBinaryPath = (customBinaryPath === null || customBinaryPath === "")
          ? null
          : String(customBinaryPath);
      } else {
        nextCustomBinaryPath = existing ? (existing.custom_binary_path ?? null) : null;
      }

      // setAsDefault semantics (04 §5.4 #2):
      // - if enabled === false -> is_default = 0
      // - if setAsDefault === true OR no existing enabled default -> is_default = 1
      // - if setAsDefault omitted/false AND existing is already default -> preserve is_default = 1
      // - otherwise -> is_default = 0
      let nextIsDefault = 0;
      if (enabledInt === 1) {
        const currentDefault = this.#db.prepare(
          "SELECT provider_id FROM agent_connections WHERE is_default = 1 AND enabled = 1 LIMIT 1",
        ).get();
        if (setAsDefault === true || !currentDefault || existing?.is_default === 1) {
          nextIsDefault = 1;
        }
      }

      if (nextIsDefault === 1) {
        this.#db.prepare(
          "UPDATE agent_connections SET is_default = 0, updated_at = ? WHERE is_default = 1 AND provider_id <> ?",
        ).run(ts, providerId);
      }

      if (existing) {
        this.#db.prepare(`
          UPDATE agent_connections
          SET enabled = ?,
              is_default = ?,
              preferred_transport = ?,
              custom_binary_path = ?,
              updated_at = ?
          WHERE provider_id = ?
        `).run(enabledInt, nextIsDefault, preferredTransport, nextCustomBinaryPath, ts, providerId);
      } else {
        this.#db.prepare(`
          INSERT INTO agent_connections (
            provider_id, enabled, is_default, preferred_transport, custom_binary_path, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(providerId, enabledInt, nextIsDefault, preferredTransport, nextCustomBinaryPath, ts, ts);
      }

      const updated = this.#db.prepare(
        "SELECT * FROM agent_connections WHERE provider_id = ?",
      ).get(providerId);
      return mapConnectionRow(updated);
    });
  }

  setDefaultProvider(providerId, { now = null } = {}) {
    assertProviderId(providerId);
    const ts = formatIsoUtc(now);

    return this.#runWriteTransaction(() => {
      const existing = this.#db.prepare(
        "SELECT * FROM agent_connections WHERE provider_id = ?",
      ).get(providerId);
      if (!existing || existing.enabled !== 1) {
        throw new WorkspaceError("PROVIDER_NOT_ENABLED", `Provider ${providerId} is not enabled`, {
          status: 409,
        });
      }
      this.#db.prepare(
        "UPDATE agent_connections SET is_default = 0, updated_at = ? WHERE is_default = 1 AND provider_id <> ?",
      ).run(ts, providerId);
      this.#db.prepare(
        "UPDATE agent_connections SET is_default = 1, updated_at = ? WHERE provider_id = ?",
      ).run(ts, providerId);
      const updated = this.#db.prepare(
        "SELECT * FROM agent_connections WHERE provider_id = ?",
      ).get(providerId);
      return mapConnectionRow(updated);
    });
  }

  disconnectProvider(providerId, { now = null } = {}) {
    assertProviderId(providerId);
    const ts = formatIsoUtc(now);

    return this.#runWriteTransaction(() => {
      const existing = this.#db.prepare(
        "SELECT * FROM agent_connections WHERE provider_id = ?",
      ).get(providerId);

      if (!existing) {
        return {
          ok: true,
          providerId,
          wasPersisted: false,
          wasDefault: false,
          defaultProviderId: this.getDefaultProviderId(),
        };
      }

      const wasDefault = existing.is_default === 1;
      this.#db.prepare(
        "UPDATE agent_connections SET enabled = 0, is_default = 0, updated_at = ? WHERE provider_id = ?",
      ).run(ts, providerId);

      if (wasDefault) {
        const enabledRows = this.#db.prepare(
          "SELECT provider_id FROM agent_connections WHERE enabled = 1",
        ).all();
        const enabledSet = new Set(enabledRows.map((row) => row.provider_id));
        const fallback = PROVIDER_PRIORITY.find((candidate) => enabledSet.has(candidate)) ?? null;
        if (fallback) {
          this.#db.prepare(
            "UPDATE agent_connections SET is_default = 1, updated_at = ? WHERE provider_id = ?",
          ).run(ts, fallback);
        }
      }

      return {
        ok: true,
        providerId,
        wasPersisted: true,
        wasDefault,
        defaultProviderId: this.getDefaultProviderId(),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Idempotency (agent_run_turns superset)
  // ---------------------------------------------------------------------------

  lookupIdempotentTurn({
    clientRequestId,
    requestFingerprint,
    endpointRouteTemplate,
    runId = null,
  }) {
    const turnRow = this.#db.prepare(
      "SELECT * FROM agent_run_turns WHERE client_request_id = ?",
    ).get(clientRequestId);

    if (!turnRow) {
      return { kind: "miss", run: null, turn: null, sessionReset: false };
    }

    const fingerprintMatches = turnRow.request_fingerprint === requestFingerprint;
    let scopeMatches = false;
    if (endpointRouteTemplate === ENDPOINT_CREATE_RUN) {
      scopeMatches = turnRow.turn_index === 1;
    } else if (endpointRouteTemplate === ENDPOINT_CREATE_MESSAGE) {
      scopeMatches = turnRow.run_id === runId;
    }

    if (!fingerprintMatches || !scopeMatches) {
      return { kind: "conflict", run: null, turn: null, sessionReset: false };
    }

    const run = this.getRun(turnRow.run_id);
    const turn = mapTurnRow(turnRow);
    return {
      kind: "hit",
      run,
      turn,
      sessionReset: turnRow.session_reset === 1,
    };
  }

  // ---------------------------------------------------------------------------
  // Artifacts sync & read-time validation
  // ---------------------------------------------------------------------------

  syncArtifacts(runId, { now = null } = {}) {
    const runRow = this.#db.prepare(
      "SELECT run_id, artifacts_json FROM agent_runs WHERE run_id = ?",
    ).get(runId);
    if (!runRow) {
      throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Agent run not found: ${runId}`, { status: 404 });
    }

    const prev = parseArtifactsJson(runRow.artifacts_json);

    const draftRows = this.#db.prepare(`
      SELECT DISTINCT a.artifact_id
      FROM agent_run_artifacts a
      INNER JOIN mail_drafts d ON d.draft_id = a.artifact_id
      WHERE a.run_id = ?
        AND a.artifact_kind = 'draft'
        AND d.status <> 'cancelled'
      ORDER BY a.artifact_id ASC
    `).all(runId);

    const todoRows = this.#db.prepare(`
      SELECT DISTINCT t.id AS todo_id
      FROM agent_run_artifacts a
      INNER JOIN action_items t
        ON t.id = CAST(a.artifact_id AS INTEGER)
       AND CAST(t.id AS TEXT) = a.artifact_id
      WHERE a.run_id = ?
        AND a.artifact_kind = 'todo'
      ORDER BY t.id ASC
    `).all(runId);

    const next = normalizeArtifacts({
      draftIds: draftRows.map((row) => row.artifact_id),
      todoIds: todoRows.map((row) => row.todo_id),
    });

    const prevDraftSet = new Set(prev.draftIds);
    const nextDraftSet = new Set(next.draftIds);
    const prevTodoSet = new Set(prev.todoIds);
    const nextTodoSet = new Set(next.todoIds);

    const artifactsAdded = {
      draftIds: next.draftIds.filter((id) => !prevDraftSet.has(id)),
      todoIds: next.todoIds.filter((id) => !prevTodoSet.has(id)),
    };
    const artifactsRemoved = {
      draftIds: prev.draftIds.filter((id) => !nextDraftSet.has(id)),
      todoIds: prev.todoIds.filter((id) => !nextTodoSet.has(id)),
    };

    const nextJson = JSON.stringify(next);
    const hasDiff = artifactsAdded.draftIds.length > 0
      || artifactsAdded.todoIds.length > 0
      || artifactsRemoved.draftIds.length > 0
      || artifactsRemoved.todoIds.length > 0;

    if (hasDiff || nextJson !== runRow.artifacts_json) {
      const ts = formatIsoUtc(now);
      this.#db.prepare(
        "UPDATE agent_runs SET artifacts_json = ?, updated_at = ? WHERE run_id = ?",
      ).run(nextJson, ts, runId);
    }

    return {
      artifacts: next,
      artifactsAdded,
      artifactsRemoved,
    };
  }

  validateArtifactsOnRead(runRow, { liveDraftIds = null, liveTodoIds = null } = {}) {
    if (!runRow) return { draftIds: [], todoIds: [] };
    const raw = runRow.artifacts_json !== undefined ? runRow.artifacts_json : runRow.artifacts;
    const prev = parseArtifactsJson(raw);

    if (prev.draftIds.length === 0 && prev.todoIds.length === 0) {
      return prev;
    }

    let validDraftIds = [];
    if (prev.draftIds.length > 0) {
      if (liveDraftIds instanceof Set) {
        validDraftIds = prev.draftIds.filter((id) => liveDraftIds.has(id));
      } else {
        const liveSet = queryLiveDraftIds(this.#db, prev.draftIds);
        validDraftIds = prev.draftIds.filter((id) => liveSet.has(id));
      }
    }

    let validTodoIds = [];
    if (prev.todoIds.length > 0) {
      if (liveTodoIds instanceof Set) {
        validTodoIds = prev.todoIds.filter((id) => liveTodoIds.has(id));
      } else {
        const liveSet = queryLiveTodoIds(this.#db, prev.todoIds);
        validTodoIds = prev.todoIds.filter((id) => liveSet.has(id));
      }
    }

    // Keep read paths strictly read-only (never execute UPDATE on GET).
    return normalizeArtifacts({ draftIds: validDraftIds, todoIds: validTodoIds });
  }

  // ---------------------------------------------------------------------------
  // Mapping helpers
  // ---------------------------------------------------------------------------

  #mapRunSummaryRow(row, liveArtifacts = undefined) {
    const artifacts = this.validateArtifactsOnRead(row, liveArtifacts);
    return {
      runId: row.run_id,
      providerId: row.provider_id,
      transport: row.transport,
      sourceKind: row.source_kind,
      emailId: row.email_id ?? null,
      emailIds: parseEmailIdsJson(row.email_ids_json),
      threadId: row.thread_id ?? null,
      attachmentId: row.attachment_id ?? null,
      title: row.title,
      status: row.status,
      latestTurnIndex: row.latest_turn_index,
      artifacts,
      errorCode: row.error_code ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at ?? null,
    };
  }

  #mapRunRow(row) {
    if (!row) return null;
    return {
      ...this.#mapRunSummaryRow(row),
      skillReady: row.skill_ready === 1,
      errorMessage: row.error_message ?? null,
    };
  }

  #appendEventInternal(runId, turnIndex, eventType, payload, ts) {
    const row = this.#db.prepare(
      "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM agent_run_events WHERE run_id = ?",
    ).get(runId);
    const seq = Number(row?.max_seq ?? 0) + 1;
    const payloadJson = JSON.stringify(payload ?? {});
    this.#db.prepare(`
      INSERT INTO agent_run_events (run_id, turn_index, seq, event_type, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(runId, turnIndex, seq, eventType, payloadJson, ts);
    return {
      seq,
      runId,
      turnIndex,
      eventType,
      payload: JSON.parse(payloadJson),
      createdAt: ts,
    };
  }

  #flushKey(runId, turnIndex) {
    return `${runId}:${turnIndex}`;
  }

  #takePendingMarkdown(runId, turnIndex) {
    const key = this.#flushKey(runId, turnIndex);
    const entry = this.#pendingFlushes.get(key);
    if (!entry) return undefined;
    clearTimeout(entry.timer);
    this.#pendingFlushes.delete(key);
    return entry.markdown;
  }

  // ---------------------------------------------------------------------------
  // Run & Turn Lifecycle
  // ---------------------------------------------------------------------------

  createRunWithInitialTurn({
    runId = generateRunId(),
    turnId = generateTurnId(),
    clientRequestId,
    requestFingerprint,
    providerId,
    transport,
    sessionCwdKey,
    skillReady = false,
    sourceKind,
    emailId = null,
    emailIds = [],
    threadId = null,
    attachmentId = null,
    title = "",
    prompt,
    now = null,
  }) {
    assertProviderId(providerId);
    assertTransport(transport);
    if (!VALID_SOURCE_KINDS.has(sourceKind)) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", `Invalid sourceKind: ${String(sourceKind)}`, { status: 400 });
    }
    const ts = formatIsoUtc(now);
    const skillReadyInt = skillReady ? 1 : 0;
    const emailIdsJson = JSON.stringify(Array.isArray(emailIds) ? emailIds : []);

    return this.#runWriteTransaction(() => {
      this.#db.prepare(`
        INSERT INTO agent_runs (
          run_id, client_request_id, request_fingerprint, provider_id, transport,
          acp_session_id, session_cwd_key, skill_ready, source_kind,
          email_id, email_ids_json, thread_id, attachment_id, title,
          status, latest_turn_index, artifacts_json, error_code, error_message,
          created_at, updated_at, completed_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          NULL, ?, ?, ?,
          ?, ?, ?, ?, ?,
          'running', 1, '{"draftIds":[],"todoIds":[]}', NULL, NULL,
          ?, ?, NULL
        )
      `).run(
        runId,
        clientRequestId,
        requestFingerprint,
        providerId,
        transport,
        sessionCwdKey,
        skillReadyInt,
        sourceKind,
        emailId ?? null,
        emailIdsJson,
        threadId ?? null,
        attachmentId ?? null,
        title ?? "",
        ts,
        ts,
      );

      this.#db.prepare(`
        INSERT INTO agent_run_turns (
          turn_id, run_id, turn_index, session_reset,
          client_request_id, request_fingerprint, user_prompt, assistant_markdown,
          status, stop_reason, usage_json, error_code, error_message,
          created_at, updated_at, completed_at
        ) VALUES (
          ?, ?, 1, 0,
          ?, ?, ?, '',
          'running', NULL, NULL, NULL, NULL,
          ?, ?, NULL
        )
      `).run(
        turnId,
        runId,
        clientRequestId,
        requestFingerprint,
        prompt,
        ts,
        ts,
      );

      const ev1 = this.#appendEventInternal(runId, 1, "run_started", {
        providerId,
        transport,
        sourceKind,
        skillReady: Boolean(skillReady),
      }, ts);
      const ev2 = this.#appendEventInternal(runId, 1, "turn_started", {
        turnId,
        turnIndex: 1,
        sessionReset: false,
      }, ts);

      const runRow = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
      const turnRow = this.#db.prepare("SELECT * FROM agent_run_turns WHERE turn_id = ?").get(turnId);
      return {
        run: this.#mapRunRow(runRow),
        turn: mapTurnRow(turnRow),
        events: [ev1, ev2],
      };
    });
  }

  createFollowUpTurn({
    runId,
    turnId = generateTurnId(),
    clientRequestId,
    requestFingerprint,
    prompt,
    sessionReset = false,
    transport = null,
    acpSessionId = undefined,
    now = null,
  }) {
    const ts = formatIsoUtc(now);
    const sessionResetInt = sessionReset ? 1 : 0;
    if (transport !== null && transport !== undefined) {
      assertTransport(transport);
    }

    try {
      return this.#runWriteTransaction(() => {
        const runRow = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
        if (!runRow) {
          throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Agent run not found: ${runId}`, { status: 404 });
        }
        if (ACTIVE_RUN_STATUSES.has(runRow.status)) {
          throw new WorkspaceError("RUN_BUSY", `Agent run ${runId} is currently ${runRow.status}`, {
            status: 409,
            retryable: true,
          });
        }

        const nextTurnIndex = Number(runRow.latest_turn_index) + 1;

        this.#db.prepare(`
          INSERT INTO agent_run_turns (
            turn_id, run_id, turn_index, session_reset,
            client_request_id, request_fingerprint, user_prompt, assistant_markdown,
            status, stop_reason, usage_json, error_code, error_message,
            created_at, updated_at, completed_at
          ) VALUES (
            ?, ?, ?, ?,
            ?, ?, ?, '',
            'running', NULL, NULL, NULL, NULL,
            ?, ?, NULL
          )
        `).run(
          turnId,
          runId,
          nextTurnIndex,
          sessionResetInt,
          clientRequestId,
          requestFingerprint,
          prompt,
          ts,
          ts,
        );

        const setClauses = [
          "status = 'running'",
          "latest_turn_index = ?",
          "error_code = NULL",
          "error_message = NULL",
          "updated_at = ?",
          "completed_at = NULL",
        ];
        const updateParams = [nextTurnIndex, ts];
        if (transport !== null && transport !== undefined) {
          setClauses.push("transport = ?");
          updateParams.push(transport);
        }
        if (acpSessionId !== undefined) {
          const nextAcpSessionId = acpSessionId === null
            ? null
            : (typeof acpSessionId === "string" && acpSessionId.length > 0 ? acpSessionId : null);
          setClauses.push("acp_session_id = ?");
          updateParams.push(nextAcpSessionId);
        }
        updateParams.push(runId);

        this.#db.prepare(`
          UPDATE agent_runs
          SET ${setClauses.join(", ")}
          WHERE run_id = ?
        `).run(...updateParams);

        const event = this.#appendEventInternal(runId, nextTurnIndex, "turn_started", {
          turnId,
          turnIndex: nextTurnIndex,
          sessionReset: Boolean(sessionReset),
        }, ts);

        const updatedRunRow = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
        const createdTurnRow = this.#db.prepare("SELECT * FROM agent_run_turns WHERE turn_id = ?").get(turnId);
        return {
          run: this.#mapRunRow(updatedRunRow),
          turn: mapTurnRow(createdTurnRow),
          event,
          deduplicated: false,
          sessionReset: Boolean(sessionReset),
        };
      });
    } catch (error) {
      const msg = String(error?.message || "");
      const isClientReqUnique = (error?.errcode === 2067 || error?.code === "SQLITE_CONSTRAINT_UNIQUE" || error?.code === "ERR_SQLITE_ERROR")
        && /UNIQUE constraint failed/i.test(msg)
        && /client_request_id/i.test(msg);
      if (isClientReqUnique) {
        const lookup = this.lookupIdempotentTurn({
          clientRequestId,
          requestFingerprint,
          endpointRouteTemplate: ENDPOINT_CREATE_MESSAGE,
          runId,
        });
        if (lookup.kind === "hit") {
          return {
            run: lookup.run,
            turn: lookup.turn,
            event: null,
            deduplicated: true,
            sessionReset: lookup.sessionReset,
          };
        }
        if (lookup.kind === "conflict") {
          throw new WorkspaceError(
            "CLIENT_REQUEST_ID_CONFLICT",
            "clientRequestId already used with a different request payload or run",
            { status: 409, retryable: false },
          );
        }
      }
      throw error;
    }
  }

  appendEvent(runId, turnIndex, eventType, payload, { now = null } = {}) {
    const ts = formatIsoUtc(now);
    return this.#runWriteTransaction(() => this.#appendEventInternal(runId, turnIndex, eventType, payload, ts));
  }

  updateTurnMarkdown(runId, turnIndex, markdown, { now = null } = {}) {
    this.#takePendingMarkdown(runId, turnIndex);
    const ts = formatIsoUtc(now);
    const text = String(markdown ?? "");
    this.#db.prepare(
      "UPDATE agent_run_turns SET assistant_markdown = ?, updated_at = ? WHERE run_id = ? AND turn_index = ?",
    ).run(text, ts, runId, turnIndex);
  }

  scheduleMarkdownFlush(runId, turnIndex, markdown, intervalMs = 400) {
    const key = this.#flushKey(runId, turnIndex);
    const text = String(markdown ?? "");
    const existing = this.#pendingFlushes.get(key);
    if (existing) {
      existing.markdown = text;
      return;
    }
    const timer = setTimeout(() => {
      try {
        this.flushMarkdown(runId, turnIndex);
      } catch {
        // Ignore flush failures if DB was already closed during shutdown.
      }
    }, Math.max(0, Number(intervalMs) || 0));
    timer.unref?.();
    this.#pendingFlushes.set(key, { runId, turnIndex, markdown: text, timer });
  }

  flushMarkdown(runId, turnIndex, { now = null } = {}) {
    const pending = this.#takePendingMarkdown(runId, turnIndex);
    if (pending === undefined) return false;
    const ts = formatIsoUtc(now);
    const result = this.#db.prepare(`
      UPDATE agent_run_turns
      SET assistant_markdown = ?, updated_at = ?
      WHERE run_id = ?
        AND turn_index = ?
        AND status IN ('running', 'waiting_permission')
        AND EXISTS (
          SELECT 1 FROM agent_runs
          WHERE run_id = ? AND status IN ('running', 'waiting_permission')
        )
    `).run(pending, ts, runId, turnIndex, runId);
    return Number(result?.changes ?? 0) > 0;
  }

  clearMarkdownFlushes({ flush = false } = {}) {
    const entries = [...this.#pendingFlushes.values()];
    this.#pendingFlushes.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      if (flush) {
        try {
          const ts = formatIsoUtc();
          this.#db.prepare(`
            UPDATE agent_run_turns
            SET assistant_markdown = ?, updated_at = ?
            WHERE run_id = ?
              AND turn_index = ?
              AND status IN ('running', 'waiting_permission')
              AND EXISTS (
                SELECT 1 FROM agent_runs
                WHERE run_id = ? AND status IN ('running', 'waiting_permission')
              )
          `).run(entry.markdown, ts, entry.runId, entry.turnIndex, entry.runId);
        } catch {
          // Best-effort flush on teardown.
        }
      }
    }
  }

  setRunAcpSessionId(runId, acpSessionId, { now = null } = {}) {
    const ts = formatIsoUtc(now);
    this.#db.prepare(
      "UPDATE agent_runs SET acp_session_id = ?, updated_at = ? WHERE run_id = ?",
    ).run(acpSessionId ?? null, ts, runId);
  }

  setRunTransport(runId, transport, { now = null } = {}) {
    assertTransport(transport);
    const ts = formatIsoUtc(now);
    this.#db.prepare(
      "UPDATE agent_runs SET transport = ?, updated_at = ? WHERE run_id = ?",
    ).run(transport, ts, runId);
  }

  setRunSkillReady(runId, skillReady, { now = null } = {}) {
    const ts = formatIsoUtc(now);
    this.#db.prepare(
      "UPDATE agent_runs SET skill_ready = ?, updated_at = ? WHERE run_id = ?",
    ).run(skillReady ? 1 : 0, ts, runId);
  }

  setWaitingPermission(runId, turnIndex, { now = null } = {}) {
    const ts = formatIsoUtc(now);
    return this.#runWriteTransaction(() => {
      this.#db.prepare(`
        UPDATE agent_runs
        SET status = 'waiting_permission', updated_at = ?, completed_at = NULL
        WHERE run_id = ? AND status IN ('running', 'waiting_permission')
      `).run(ts, runId);
      this.#db.prepare(`
        UPDATE agent_run_turns
        SET status = 'waiting_permission', updated_at = ?, completed_at = NULL
        WHERE run_id = ? AND turn_index = ? AND status IN ('running', 'waiting_permission')
      `).run(ts, runId, turnIndex);
    });
  }

  setRunningFromPermission(runId, turnIndex, { now = null } = {}) {
    const ts = formatIsoUtc(now);
    return this.#runWriteTransaction(() => {
      this.#db.prepare(`
        UPDATE agent_runs
        SET status = 'running', updated_at = ?, completed_at = NULL
        WHERE run_id = ? AND status IN ('running', 'waiting_permission')
      `).run(ts, runId);
      this.#db.prepare(`
        UPDATE agent_run_turns
        SET status = 'running', updated_at = ?, completed_at = NULL
        WHERE run_id = ? AND turn_index = ? AND status IN ('running', 'waiting_permission')
      `).run(ts, runId, turnIndex);
    });
  }

  completeTurnAndRun(runId, turnIndex, {
    stopReason = null,
    usage = null,
    assistantMarkdown,
    now = null,
  } = {}) {
    const ts = formatIsoUtc(now);
    const pendingMarkdown = this.#takePendingMarkdown(runId, turnIndex);
    const finalMarkdown = assistantMarkdown !== undefined ? String(assistantMarkdown) : pendingMarkdown;

    return this.#runWriteTransaction(() => {
      const runRow = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
      const turnRow = this.#db.prepare(
        "SELECT * FROM agent_run_turns WHERE run_id = ? AND turn_index = ?",
      ).get(runId, turnIndex);
      if (!runRow || !turnRow) {
        throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Turn ${turnIndex} not found for run ${runId}`, {
          status: 404,
        });
      }

      if (TERMINAL_RUN_STATUSES.has(turnRow.status) || TERMINAL_RUN_STATUSES.has(runRow.status)) {
        const existingRun = this.#mapRunRow(runRow);
        return {
          run: existingRun,
          turn: mapTurnRow(turnRow),
          events: [],
          alreadyTerminal: true,
          artifacts: existingRun.artifacts,
          artifactsAdded: { draftIds: [], todoIds: [] },
          artifactsRemoved: { draftIds: [], todoIds: [] },
        };
      }

      const syncResult = this.syncArtifacts(runId, { now: ts });
      const usageJson = usage == null ? null : JSON.stringify(usage);

      if (finalMarkdown !== undefined) {
        this.#db.prepare(`
          UPDATE agent_run_turns
          SET status = 'completed',
              stop_reason = ?,
              usage_json = ?,
              assistant_markdown = ?,
              updated_at = ?,
              completed_at = ?
          WHERE run_id = ? AND turn_index = ?
        `).run(stopReason ?? null, usageJson, finalMarkdown, ts, ts, runId, turnIndex);
      } else {
        this.#db.prepare(`
          UPDATE agent_run_turns
          SET status = 'completed',
              stop_reason = ?,
              usage_json = ?,
              updated_at = ?,
              completed_at = ?
          WHERE run_id = ? AND turn_index = ?
        `).run(stopReason ?? null, usageJson, ts, ts, runId, turnIndex);
      }

      this.#db.prepare(`
        UPDATE agent_runs
        SET status = 'completed',
            error_code = NULL,
            error_message = NULL,
            updated_at = ?,
            completed_at = ?
        WHERE run_id = ?
      `).run(ts, ts, runId);

      const turnCompletedEvent = this.#appendEventInternal(runId, turnIndex, "turn_completed", {
        turnId: turnRow.turn_id,
        turnIndex,
        stopReason: stopReason ?? null,
        usage: usage ?? null,
        artifacts: syncResult.artifacts,
      }, ts);
      const runCompletedEvent = this.#appendEventInternal(runId, turnIndex, "run_completed", {
        latestTurnIndex: turnIndex,
        artifacts: syncResult.artifacts,
      }, ts);

      const updatedRunRow = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
      const updatedTurnRow = this.#db.prepare(
        "SELECT * FROM agent_run_turns WHERE run_id = ? AND turn_index = ?",
      ).get(runId, turnIndex);

      return {
        run: this.#mapRunRow(updatedRunRow),
        turn: mapTurnRow(updatedTurnRow),
        events: [turnCompletedEvent, runCompletedEvent],
        ...syncResult,
      };
    });
  }

  failTurnAndRun(runId, turnIndex, {
    errorCode = "AGENT_TURN_FAILED",
    errorMessage = "",
    retryable = false,
    assistantMarkdown,
    now = null,
  } = {}) {
    const ts = formatIsoUtc(now);
    const pendingMarkdown = this.#takePendingMarkdown(runId, turnIndex);
    const finalMarkdown = assistantMarkdown !== undefined ? String(assistantMarkdown) : pendingMarkdown;
    const code = String(errorCode || "AGENT_TURN_FAILED");
    const message = errorMessage == null ? "" : String(errorMessage);

    return this.#runWriteTransaction(() => {
      const runRow = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
      const turnRow = this.#db.prepare(
        "SELECT * FROM agent_run_turns WHERE run_id = ? AND turn_index = ?",
      ).get(runId, turnIndex);
      if (!runRow || !turnRow) {
        throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Turn ${turnIndex} not found for run ${runId}`, {
          status: 404,
        });
      }

      if (TERMINAL_RUN_STATUSES.has(turnRow.status) || TERMINAL_RUN_STATUSES.has(runRow.status)) {
        const existingRun = this.#mapRunRow(runRow);
        return {
          run: existingRun,
          turn: mapTurnRow(turnRow),
          event: null,
          alreadyTerminal: true,
          artifacts: existingRun.artifacts,
          artifactsAdded: { draftIds: [], todoIds: [] },
          artifactsRemoved: { draftIds: [], todoIds: [] },
        };
      }

      const syncResult = this.syncArtifacts(runId, { now: ts });

      if (finalMarkdown !== undefined) {
        this.#db.prepare(`
          UPDATE agent_run_turns
          SET status = 'failed',
              error_code = ?,
              error_message = ?,
              assistant_markdown = ?,
              updated_at = ?,
              completed_at = ?
          WHERE run_id = ? AND turn_index = ?
        `).run(code, message, finalMarkdown, ts, ts, runId, turnIndex);
      } else {
        this.#db.prepare(`
          UPDATE agent_run_turns
          SET status = 'failed',
              error_code = ?,
              error_message = ?,
              updated_at = ?,
              completed_at = ?
          WHERE run_id = ? AND turn_index = ?
        `).run(code, message, ts, ts, runId, turnIndex);
      }

      this.#db.prepare(`
        UPDATE agent_runs
        SET status = 'failed',
            error_code = ?,
            error_message = ?,
            updated_at = ?,
            completed_at = ?
        WHERE run_id = ?
      `).run(code, message, ts, ts, runId);

      const event = this.#appendEventInternal(runId, turnIndex, "run_failed", {
        turnIndex,
        errorCode: code,
        errorMessage: message,
        retryable: Boolean(retryable),
        artifacts: syncResult.artifacts,
      }, ts);

      const updatedRunRow = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
      const updatedTurnRow = this.#db.prepare(
        "SELECT * FROM agent_run_turns WHERE run_id = ? AND turn_index = ?",
      ).get(runId, turnIndex);

      return {
        run: this.#mapRunRow(updatedRunRow),
        turn: mapTurnRow(updatedTurnRow),
        event,
        ...syncResult,
      };
    });
  }

  cancelTurnAndRun(runId, turnIndex = null, {
    cancelledBy = "user",
    assistantMarkdown,
    now = null,
  } = {}) {
    const ts = formatIsoUtc(now);
    let takenPendingMarkdown;
    let hasTakenPendingMarkdown = false;

    return this.#runWriteTransaction(() => {
      const runRow = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
      if (!runRow) {
        throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Agent run not found: ${runId}`, { status: 404 });
      }

      const targetTurnIndex = turnIndex ?? runRow.latest_turn_index;
      if (!hasTakenPendingMarkdown) {
        takenPendingMarkdown = this.#takePendingMarkdown(runId, targetTurnIndex);
        hasTakenPendingMarkdown = true;
      }
      const finalMarkdown = assistantMarkdown !== undefined ? String(assistantMarkdown) : takenPendingMarkdown;

      if (TERMINAL_RUN_STATUSES.has(runRow.status)) {
        const run = this.#mapRunRow(runRow);
        const turnRow = this.#db.prepare(
          "SELECT * FROM agent_run_turns WHERE run_id = ? AND turn_index = ?",
        ).get(runId, targetTurnIndex);
        return {
          run,
          turn: mapTurnRow(turnRow),
          event: null,
          alreadyTerminal: true,
          artifacts: run.artifacts,
          artifactsAdded: { draftIds: [], todoIds: [] },
          artifactsRemoved: { draftIds: [], todoIds: [] },
        };
      }

      const syncResult = this.syncArtifacts(runId, { now: ts });

      if (finalMarkdown !== undefined) {
        this.#db.prepare(`
          UPDATE agent_run_turns
          SET status = 'cancelled',
              assistant_markdown = ?,
              updated_at = ?,
              completed_at = ?
          WHERE run_id = ? AND turn_index = ? AND status IN ('running', 'waiting_permission')
        `).run(finalMarkdown, ts, ts, runId, targetTurnIndex);
      } else {
        this.#db.prepare(`
          UPDATE agent_run_turns
          SET status = 'cancelled',
              updated_at = ?,
              completed_at = ?
          WHERE run_id = ? AND turn_index = ? AND status IN ('running', 'waiting_permission')
        `).run(ts, ts, runId, targetTurnIndex);
      }

      // Defensive catch-all for any other active turn under the same run.
      this.#db.prepare(`
        UPDATE agent_run_turns
        SET status = 'cancelled',
            updated_at = ?,
            completed_at = ?
        WHERE run_id = ? AND status IN ('running', 'waiting_permission')
      `).run(ts, ts, runId);

      this.#db.prepare(`
        UPDATE agent_runs
        SET status = 'cancelled',
            updated_at = ?,
            completed_at = ?
        WHERE run_id = ?
      `).run(ts, ts, runId);

      const event = this.#appendEventInternal(runId, targetTurnIndex, "run_cancelled", {
        turnIndex: targetTurnIndex,
        cancelledBy,
        artifacts: syncResult.artifacts,
      }, ts);

      const updatedRunRow = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
      const updatedTurnRow = this.#db.prepare(
        "SELECT * FROM agent_run_turns WHERE run_id = ? AND turn_index = ?",
      ).get(runId, targetTurnIndex);

      return {
        run: this.#mapRunRow(updatedRunRow),
        turn: mapTurnRow(updatedTurnRow),
        event,
        alreadyTerminal: false,
        ...syncResult,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Queries & Permission Event Lookup
  // ---------------------------------------------------------------------------

  hasPermissionRequestEvent(runId, reqId) {
    if (typeof runId !== "string" || typeof reqId !== "string" || !reqId) return false;
    const row = this.#db.prepare(`
      SELECT 1 AS found
      FROM agent_run_events
      WHERE run_id = ?
        AND event_type = 'permission_request'
        AND json_extract(payload_json, '$.reqId') = ?
      LIMIT 1
    `).get(runId, reqId);
    return Boolean(row);
  }

  listRuns({
    emailId,
    threadId,
    threadIdNull,
    attachmentId,
    sourceKind,
    limit = 20,
    cursor = null,
  } = {}) {
    let wantThreadIdNull = false;
    if (threadIdNull !== undefined && threadIdNull !== null) {
      if (threadIdNull === true || threadIdNull === "1" || threadIdNull === 1) {
        wantThreadIdNull = true;
      } else if (threadIdNull === false || threadIdNull === "0" || threadIdNull === 0) {
        wantThreadIdNull = false;
      } else {
        throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid threadIdNull filter", { status: 400 });
      }
    }

    const hasThreadId = threadId !== undefined && threadId !== null && threadId !== "";
    if (wantThreadIdNull && hasThreadId) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", "threadId and threadIdNull are mutually exclusive", {
        status: 400,
      });
    }

    const parsedLimit = Number(limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 50) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", "limit must be an integer between 1 and 50", {
        status: 400,
      });
    }

    if (sourceKind !== undefined && sourceKind !== null && !VALID_SOURCE_KINDS.has(sourceKind)) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", `Invalid sourceKind filter: ${String(sourceKind)}`, {
        status: 400,
      });
    }

    const clauses = [];
    const params = [];

    if (emailId !== undefined && emailId !== null) {
      const n = Number(emailId);
      if (!Number.isInteger(n) || n <= 0) {
        throw new WorkspaceError("INVALID_AGENT_REQUEST", "emailId must be a positive integer", { status: 400 });
      }
      clauses.push("email_id = ?");
      params.push(n);
    }

    if (wantThreadIdNull) {
      clauses.push("thread_id IS NULL");
    } else if (hasThreadId) {
      clauses.push("thread_id = ?");
      params.push(String(threadId));
    }

    if (attachmentId !== undefined && attachmentId !== null) {
      const n = Number(attachmentId);
      if (!Number.isInteger(n) || n <= 0) {
        throw new WorkspaceError("INVALID_AGENT_REQUEST", "attachmentId must be a positive integer", { status: 400 });
      }
      clauses.push("attachment_id = ?");
      params.push(n);
    }

    if (sourceKind !== undefined && sourceKind !== null) {
      clauses.push("source_kind = ?");
      params.push(sourceKind);
    }

    if (cursor !== undefined && cursor !== null && cursor !== "") {
      const decoded = decodeRunCursor(cursor);
      clauses.push("(created_at < ? OR (created_at = ? AND run_id < ?))");
      params.push(decoded.c, decoded.c, decoded.id);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.#db.prepare(`
      SELECT * FROM agent_runs
      ${whereSql}
      ORDER BY created_at DESC, run_id DESC
      LIMIT ?
    `).all(...params, parsedLimit + 1);

    const hasMore = rows.length > parsedLimit;
    const pageRows = hasMore ? rows.slice(0, parsedLimit) : rows;

    // Batch-validate referenced draftIds and todoIds in at most 2 queries across
    // the entire page (eliminates N+1 queries and stays strictly read-only).
    const allDraftIds = new Set();
    const allTodoIds = new Set();
    for (const row of pageRows) {
      const parsed = parseArtifactsJson(row.artifacts_json);
      for (const draftId of parsed.draftIds) allDraftIds.add(draftId);
      for (const todoId of parsed.todoIds) allTodoIds.add(todoId);
    }

    const liveDraftIds = allDraftIds.size > 0
      ? queryLiveDraftIds(this.#db, [...allDraftIds])
      : new Set();

    const liveTodoIds = allTodoIds.size > 0
      ? queryLiveTodoIds(this.#db, [...allTodoIds])
      : new Set();

    const batchLive = { liveDraftIds, liveTodoIds };
    const items = pageRows.map((row) => this.#mapRunSummaryRow(row, batchLive));
    const lastRow = pageRows.at(-1);
    const nextCursor = hasMore && lastRow
      ? encodeRunCursor({ createdAt: lastRow.created_at, runId: lastRow.run_id })
      : null;

    return { items, nextCursor };
  }

  getRun(runId) {
    const row = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
    return this.#mapRunRow(row);
  }

  getRunInternal(runId) {
    const row = this.#db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId);
    if (!row) return null;
    return {
      ...this.#mapRunRow(row),
      emailIdsJson: row.email_ids_json ?? null,
      acpSessionId: row.acp_session_id ?? null,
      sessionCwdKey: row.session_cwd_key,
      clientRequestId: row.client_request_id,
      requestFingerprint: row.request_fingerprint,
    };
  }

  getTurns(runId) {
    const rows = this.#db.prepare(
      "SELECT * FROM agent_run_turns WHERE run_id = ? ORDER BY turn_index ASC",
    ).all(runId);
    return rows.map(mapTurnRow);
  }

  getTurn(runId, turnIndex) {
    const row = this.#db.prepare(
      "SELECT * FROM agent_run_turns WHERE run_id = ? AND turn_index = ?",
    ).get(runId, turnIndex);
    return mapTurnRow(row);
  }

  getLatestEventSeq(runId) {
    const row = this.#db.prepare(
      "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM agent_run_events WHERE run_id = ?",
    ).get(runId);
    return Number(row?.max_seq ?? 0);
  }

  getRunDetail(runId, { afterSeq = 0, eventLimit = 200 } = {}) {
    const parsedAfterSeq = Number(afterSeq);
    if (!Number.isInteger(parsedAfterSeq) || parsedAfterSeq < 0) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", "afterSeq must be a non-negative integer", {
        status: 400,
      });
    }
    const parsedEventLimit = Number(eventLimit);
    if (!Number.isInteger(parsedEventLimit) || parsedEventLimit < 1 || parsedEventLimit > 500) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", "eventLimit must be an integer between 1 and 500", {
        status: 400,
      });
    }

    const run = this.getRun(runId);
    if (!run) return null;

    const turns = this.getTurns(runId);
    const eventRows = this.#db.prepare(`
      SELECT * FROM agent_run_events
      WHERE run_id = ? AND seq > ?
      ORDER BY seq ASC
      LIMIT ?
    `).all(runId, parsedAfterSeq, parsedEventLimit + 1);

    const eventsHasMore = eventRows.length > parsedEventLimit;
    const events = (eventsHasMore ? eventRows.slice(0, parsedEventLimit) : eventRows).map(mapEventRow);

    return {
      run,
      turns,
      events,
      eventsHasMore,
    };
  }

  getEventsAfter(runId, afterSeq = 0, maxSeq = null) {
    const parsedAfterSeq = Number(afterSeq);
    if (!Number.isInteger(parsedAfterSeq) || parsedAfterSeq < 0) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", "afterSeq must be a non-negative integer", {
        status: 400,
      });
    }
    if (maxSeq !== null && maxSeq !== undefined) {
      const parsedMaxSeq = Number(maxSeq);
      if (!Number.isInteger(parsedMaxSeq) || parsedMaxSeq < 0) {
        throw new WorkspaceError("INVALID_AGENT_REQUEST", "maxSeq must be a non-negative integer", {
          status: 400,
        });
      }
      return this.#db.prepare(`
        SELECT * FROM agent_run_events
        WHERE run_id = ? AND seq > ? AND seq <= ?
        ORDER BY seq ASC
      `).all(runId, parsedAfterSeq, parsedMaxSeq).map(mapEventRow);
    }
    return this.#db.prepare(`
      SELECT * FROM agent_run_events
      WHERE run_id = ? AND seq > ?
      ORDER BY seq ASC
    `).all(runId, parsedAfterSeq).map(mapEventRow);
  }

  listActiveRuns({ providerId = null } = {}) {
    if (providerId) {
      return this.#db.prepare(`
        SELECT * FROM agent_runs
        WHERE status IN ('running', 'waiting_permission')
          AND provider_id = ?
        ORDER BY created_at DESC, run_id DESC
      `).all(providerId).map((row) => this.#mapRunRow(row));
    }
    return this.#db.prepare(`
      SELECT * FROM agent_runs
      WHERE status IN ('running', 'waiting_permission')
      ORDER BY created_at DESC, run_id DESC
    `).all().map((row) => this.#mapRunRow(row));
  }

  countActiveRuns() {
    const row = this.#db.prepare(
      "SELECT COUNT(*) AS cnt FROM agent_runs WHERE status IN ('running', 'waiting_permission')",
    ).get();
    return Number(row?.cnt ?? 0);
  }

  listSessionCwdKeys() {
    return this.#db.prepare("SELECT DISTINCT session_cwd_key FROM agent_runs")
      .all()
      .map((row) => row.session_cwd_key);
  }

  // ---------------------------------------------------------------------------
  // Recovery, Retention Pruning & Status Totals
  // ---------------------------------------------------------------------------

  recoverInterruptedRuns({ now = null } = {}) {
    const ts = formatIsoUtc(now);
    const errorCode = "SIDECAR_RESTARTED";
    const defaultMessage = "Sidecar restarted while run was active";

    return this.#runWriteTransaction(() => {
      const affectedRuns = this.#db.prepare(`
        SELECT run_id, latest_turn_index
        FROM agent_runs
        WHERE status IN ('running', 'waiting_permission')
      `).all();

      const turnResult = this.#db.prepare(`
        UPDATE agent_run_turns
        SET status = 'failed',
            error_code = ?,
            error_message = COALESCE(error_message, ?),
            updated_at = ?,
            completed_at = ?
        WHERE status IN ('running', 'waiting_permission')
      `).run(errorCode, defaultMessage, ts, ts);

      const runResult = this.#db.prepare(`
        UPDATE agent_runs
        SET status = 'failed',
            error_code = ?,
            error_message = COALESCE(error_message, ?),
            updated_at = ?,
            completed_at = ?
        WHERE status IN ('running', 'waiting_permission')
      `).run(errorCode, defaultMessage, ts, ts);

      for (const row of affectedRuns) {
        const syncResult = this.syncArtifacts(row.run_id, { now: ts });
        this.#appendEventInternal(row.run_id, row.latest_turn_index, "run_failed", {
          turnIndex: row.latest_turn_index,
          errorCode,
          errorMessage: defaultMessage,
          retryable: true,
          artifacts: syncResult.artifacts,
        }, ts);
      }

      return {
        recoveredRunIds: affectedRuns.map((r) => r.run_id),
        recoveredRunCount: Number(runResult.changes ?? 0),
        recoveredTurnCount: Number(turnResult.changes ?? 0),
      };
    });
  }

  pruneExpiredRuns({ now = null, retentionDays = 30, maxTerminal = 500 } = {}) {
    const nowDate = now instanceof Date ? now : (now != null ? new Date(now) : new Date());
    if (Number.isNaN(nowDate.getTime())) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", "Invalid now timestamp", { status: 400 });
    }
    const cutoffIso = new Date(nowDate.getTime() - retentionDays * 86_400_000).toISOString();
    const limit = Math.max(0, Math.floor(Number(maxTerminal)));

    return this.#runWriteTransaction(() => {
      const candidates = this.#db.prepare(`
        SELECT run_id, session_cwd_key
        FROM agent_runs
        WHERE status IN ('completed', 'failed', 'cancelled')
          AND completed_at IS NOT NULL
          AND (
            completed_at < ?
            OR run_id NOT IN (
              SELECT run_id FROM agent_runs
              WHERE status IN ('completed', 'failed', 'cancelled')
                AND completed_at IS NOT NULL
              ORDER BY completed_at DESC, run_id DESC
              LIMIT ?
            )
          )
        ORDER BY completed_at ASC, run_id ASC
      `).all(cutoffIso, limit);

      if (candidates.length === 0) {
        return { deletedRunIds: [], deletedSessionCwdKeys: [] };
      }

      const deletedRunIds = candidates.map((r) => r.run_id);
      const CHUNK_SIZE = 400;
      for (let i = 0; i < deletedRunIds.length; i += CHUNK_SIZE) {
        const chunk = deletedRunIds.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        this.#db.prepare(`DELETE FROM agent_runs WHERE run_id IN (${placeholders})`).run(...chunk);
      }

      const remainingKeys = new Set(
        this.#db.prepare("SELECT DISTINCT session_cwd_key FROM agent_runs")
          .all()
          .map((r) => r.session_cwd_key),
      );

      const deletedSessionCwdKeys = [
        ...new Set(candidates.map((r) => r.session_cwd_key).filter((k) => !remainingKeys.has(k))),
      ];

      return { deletedRunIds, deletedSessionCwdKeys };
    });
  }

  getStatusTotals() {
    const totalsByStatus = {
      running: 0,
      waiting_permission: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };

    const statusRows = this.#db.prepare(
      "SELECT status, COUNT(*) AS cnt FROM agent_runs GROUP BY status",
    ).all();
    for (const row of statusRows) {
      if (Object.hasOwn(totalsByStatus, row.status)) {
        totalsByStatus[row.status] = Number(row.cnt);
      }
    }

    const latestSettledRow = this.#db.prepare(`
      SELECT status, error_code
      FROM agent_runs
      WHERE status IN ('completed', 'failed')
      ORDER BY completed_at DESC, run_id DESC
      LIMIT 1
    `).get();
    const lastErrorCode = latestSettledRow?.status === "failed"
      ? (latestSettledRow.error_code ?? null)
      : null;

    const connectionRows = this.#db.prepare(
      "SELECT provider_id, enabled, is_default FROM agent_connections WHERE enabled = 1",
    ).all();
    const enabledProviders = connectionRows
      .map((r) => r.provider_id)
      .sort((a, b) => providerRank(a) - providerRank(b));
    const defaultRow = connectionRows.find((r) => r.is_default === 1);

    return {
      totals_by_status: totalsByStatus,
      active_runs: totalsByStatus.running + totalsByStatus.waiting_permission,
      last_error_code: lastErrorCode,
      default_provider_id: defaultRow?.provider_id ?? null,
      enabled_providers: enabledProviders,
    };
  }
}

export function createRunStore(options) {
  return new RunStore(options);
}
