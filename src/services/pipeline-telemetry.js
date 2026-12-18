const PIPELINE_PHASE_EVENT_NAMES = [
  "daily_started",
  "briefing_ready",
  "analysis_started",
  "analysis_completed",
  "artifacts_built",
  "deploy_started",
  "deploy_completed",
  "deploy_failed",
  "verification_completed",
  "verification_failed",
];

export const PIPELINE_PHASE_EVENTS = new Set(PIPELINE_PHASE_EVENT_NAMES);

/**
 * Metadata-only mail and attachment totals for one daily run.
 * Accepts either a briefing or a prepared analysis pack so every phase uses
 * the same counting rule without re-reading source messages.
 */
export function dailyRunCounts({ briefing, pack } = {}) {
  const emails = Array.isArray(pack?.emails) ? pack.emails
    : Array.isArray(briefing?.emails) ? briefing.emails : null;
  if (!emails) return {};
  return {
    inputCount: emails.length,
    attachmentCount: emails.reduce((total, email) => total + (Array.isArray(email?.attachments) ? email.attachments.length : 0), 0),
  };
}

const PREVIOUS_PHASE_EVENTS = new Map([
  ["briefing_ready", "daily_started"],
  ["analysis_completed", "analysis_started"],
  ["artifacts_built", "analysis_completed"],
  ["deploy_completed", "deploy_started"],
  ["deploy_failed", "deploy_started"],
  ["verification_completed", "deploy_completed"],
  ["verification_failed", "deploy_completed"],
]);

function requiredRunId(runId) {
  if (typeof runId !== "string" || runId.trim() === "") {
    throw new TypeError("runId must be a non-empty string");
  }
  return runId;
}

function requiredEventName(eventName) {
  if (!PIPELINE_PHASE_EVENTS.has(eventName)) {
    throw new TypeError(`Unsupported pipeline phase event: ${String(eventName)}`);
  }
  return eventName;
}

function timestamp(value, name) {
  const normalized = value instanceof Date
    ? value.toISOString()
    : value == null
      ? new Date().toISOString()
      : String(value);
  if (!normalized || !Number.isFinite(Date.parse(normalized))) {
    throw new TypeError(`${name} must be a valid timestamp`);
  }
  return normalized;
}

function metric(value, name) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
  return value;
}

function durationBetween(startAt, endAt) {
  if (typeof startAt !== "string" || typeof endAt !== "string") return null;
  const start = Date.parse(startAt);
  const end = Date.parse(endAt);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}

function inferredDurationMs(db, runId, eventName, occurredAt) {
  const previousEventName = PREVIOUS_PHASE_EVENTS.get(eventName);
  if (!previousEventName) return null;

  const previous = db.prepare(`
    SELECT occurred_at
    FROM pipeline_run_events
    WHERE run_id = ? AND event_name = ?
  `).get(runId, previousEventName);
  if (!previous) return null;

  return durationBetween(previous.occurred_at, occurredAt);
}

/** Summarize elapsed time between daily pipeline events, in milliseconds. */
export function summarizeDailyPipelineTimings(events) {
  const times = new Map();
  for (const event of events) {
    if (times.has(event.event_name)) times.set(event.event_name, null);
    else times.set(event.event_name, event.occurred_at);
  }
  const elapsed = (start, end) => durationBetween(times.get(start), times.get(end));
  const terminal = times.has("deploy_completed") !== times.has("deploy_failed")
    ? (times.has("deploy_completed") ? "deploy_completed" : "deploy_failed")
    : null;
  return {
    mechanical_ms: elapsed("daily_started", "briefing_ready"),
    snapshot_to_analysis_ms: elapsed("briefing_ready", "analysis_started"),
    analysis_ms: elapsed("analysis_started", "analysis_completed"),
    analysis_to_artifacts_ms: elapsed("analysis_completed", "artifacts_built"),
    deploy_ms: terminal ? elapsed("deploy_started", terminal) : null,
    daily_to_deploy_ms: terminal ? elapsed("daily_started", terminal) : null,
  };
}

function publicEvent(row) {
  return {
    event_id: Number(row.event_id),
    run_id: row.run_id,
    event_name: row.event_name,
    occurred_at: row.occurred_at,
    duration_ms: row.duration_ms == null ? null : Number(row.duration_ms),
    input_count: row.input_count == null ? null : Number(row.input_count),
    attachment_count: row.attachment_count == null ? null : Number(row.attachment_count),
    warning_count: row.warning_count == null ? null : Number(row.warning_count),
    created_at: row.created_at,
  };
}

function loadRun(db, runId) {
  const row = db.prepare("SELECT run_id, pipeline, status FROM pipeline_runs WHERE run_id = ?").get(runId);
  if (!row) throw new Error(`Pipeline run not found: ${runId}`);
  return row;
}

/**
 * Record one immutable, metadata-only phase event for a pipeline run.
 * Repeating the same event is idempotent and returns the original row.
 */
export function recordPipelineEvent(db, {
  runId,
  eventName,
  occurredAt = undefined,
  durationMs = null,
  inputCount = null,
  attachmentCount = null,
  warningCount = null,
} = {}) {
  const normalizedRunId = requiredRunId(runId);
  const normalizedEventName = requiredEventName(eventName);
  loadRun(db, normalizedRunId);
  const at = timestamp(occurredAt, "occurredAt");
  const duration = metric(durationMs, "durationMs")
    ?? inferredDurationMs(db, normalizedRunId, normalizedEventName, at);
  const inputs = metric(inputCount, "inputCount");
  const attachments = metric(attachmentCount, "attachmentCount");
  const warnings = metric(warningCount, "warningCount");
  const createdAt = new Date().toISOString();
  const result = db.prepare(`
    INSERT OR IGNORE INTO pipeline_run_events
      (run_id, event_name, occurred_at, duration_ms, input_count, attachment_count, warning_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    normalizedRunId,
    normalizedEventName,
    at,
    duration,
    inputs,
    attachments,
    warnings,
    createdAt,
  );
  const row = db.prepare(`
    SELECT event_id, run_id, event_name, occurred_at, duration_ms,
           input_count, attachment_count, warning_count, created_at
    FROM pipeline_run_events
    WHERE run_id = ? AND event_name = ?
  `).get(normalizedRunId, normalizedEventName);
  return { recorded: Number(result.changes || 0) === 1, event: publicEvent(row) };
}

export function readPipelineEvents(db, runId) {
  const normalizedRunId = requiredRunId(runId);
  loadRun(db, normalizedRunId);
  return db.prepare(`
    SELECT event_id, run_id, event_name, occurred_at, duration_ms,
           input_count, attachment_count, warning_count, created_at
    FROM pipeline_run_events
    WHERE run_id = ?
    ORDER BY event_id ASC
  `).all(normalizedRunId).map(publicEvent);
}
