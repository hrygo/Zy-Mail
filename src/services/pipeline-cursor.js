import { randomUUID } from "node:crypto";

const PIPELINES = new Set(["patrol", "daily"]);

function validatePipeline(pipeline) {
  if (!PIPELINES.has(pipeline)) {
    throw new TypeError(`Unknown pipeline: ${pipeline}`);
  }
  return pipeline;
}

function normalizeNow(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.length > 0) return value;
  return new Date().toISOString();
}

function toEpoch(value) {
  const epoch = Date.parse(value || "");
  return Number.isFinite(epoch) ? epoch : null;
}

function assertIndex(value, name) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
}

function publicRun(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    pipeline: row.pipeline,
    startIndex: row.start_index,
    endIndex: row.end_index,
    inputCount: row.input_count,
    status: row.status,
    briefingPath: row.briefing_path,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    error: row.error,
  };
}

function loadRunRow(db, runId) {
  return db.prepare("SELECT * FROM pipeline_runs WHERE run_id = ?").get(runId) || null;
}

export function readPipelineCursor(db, pipeline, { required = true } = {}) {
  validatePipeline(pipeline);
  const row = db.prepare("SELECT * FROM pipeline_cursors WHERE pipeline = ?").get(pipeline);
  if (!row && required) throw new Error(`Pipeline cursor is not initialized: ${pipeline}`);
  return row ?? null;
}

export function readPipelineRun(db, runId) {
  if (typeof runId !== "string" || runId.length === 0) return null;
  return publicRun(loadRunRow(db, runId));
}

export function readStagingPipelineRun(db, pipeline) {
  validatePipeline(pipeline);
  const row = db.prepare("SELECT * FROM pipeline_runs WHERE pipeline = ? AND status = 'staging'").get(pipeline);
  return publicRun(row);
}

export function beginPipelineRun(db, pipeline, options = {}) {
  validatePipeline(pipeline);
  const runId = options.runId || `${pipeline}-${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const now = normalizeNow(options.now);
  const { maxInputCount, maxEndIndex } = options;
  if (maxInputCount !== undefined && (!Number.isSafeInteger(maxInputCount) || maxInputCount < 1))
    throw new TypeError("maxInputCount must be a positive integer");
  if (maxEndIndex !== undefined) assertIndex(maxEndIndex, 'maxEndIndex');

  return db.transaction(() => {
    const cursor = readPipelineCursor(db, pipeline);
    const maxRow = db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM emails").get();
    const maxIndex = Number(maxRow?.max_id || 0);
    // A deleted/compacted database must never make a committed cursor move
    // backwards. New AUTOINCREMENT rows will still be greater than this value.
    let endIndex = Math.max(cursor.committed_index, Math.min(maxIndex, maxEndIndex ?? maxIndex));
    let inputCount = Number(db.prepare(`
      SELECT COUNT(*) AS count
      FROM emails
      WHERE id > ? AND id <= ? AND direction = 'inbound'
    `).get(cursor.committed_index, endIndex)?.count || 0);
    if (maxInputCount !== undefined && inputCount > maxInputCount) {
      const last = db.prepare(`
        SELECT id FROM emails WHERE id > ? AND id <= ? AND direction = 'inbound'
        ORDER BY id LIMIT 1 OFFSET ?
      `).get(cursor.committed_index, endIndex, maxInputCount - 1);
      endIndex = last.id;
      inputCount = maxInputCount;
    }

    try {
      db.prepare(`
        INSERT INTO pipeline_runs
          (run_id, pipeline, start_index, end_index, input_count, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'staging', ?)
      `).run(runId, pipeline, cursor.committed_index, endIndex, inputCount, now);
    } catch (error) {
      if (/unique|constraint/i.test(error?.message || "")) {
        throw new Error(`Pipeline ${pipeline} already has an active run`, { cause: error });
      }
      throw error;
    }

    return {
      runId,
      pipeline,
      startIndex: cursor.committed_index,
      endIndex,
      inputCount,
      status: "staging",
    };
  })();
}

export function loadPipelineWindow(db, { startIndex, endIndex }) {
  assertIndex(startIndex, "startIndex");
  assertIndex(endIndex, "endIndex");
  if (endIndex < startIndex) return [];
  return db.prepare(`
    SELECT *
    FROM emails
    WHERE id > ?
      AND id <= ?
      AND direction = 'inbound'
    ORDER BY id ASC
  `).all(startIndex, endIndex);
}

export function commitPipelineRun(db, run, options = {}) {
  if (!run || typeof run !== "object") throw new TypeError("run is required");
  validatePipeline(run.pipeline);
  assertIndex(run.startIndex, "run.startIndex");
  assertIndex(run.endIndex, "run.endIndex");
  const now = normalizeNow(options.now);
  const briefingPath = options.briefingPath || null;

  return db.transaction(() => {
    const current = loadRunRow(db, run.runId);
    if (!current || current.status !== "staging") {
      throw new Error(`Pipeline run is not staging: ${run.runId}`);
    }
    if (current.pipeline !== run.pipeline
      || current.start_index !== run.startIndex
      || current.end_index !== run.endIndex) {
      throw new Error(`Pipeline run snapshot mismatch: ${run.runId}`);
    }

    const cursorResult = db.prepare(`
      UPDATE pipeline_cursors
      SET committed_index = ?, last_run_id = ?, last_success_at = ?, updated_at = ?
      WHERE pipeline = ? AND committed_index = ?
    `).run(run.endIndex, run.runId, now, now, run.pipeline, run.startIndex);
    if (cursorResult.changes !== 1) {
      throw new Error(`Pipeline cursor conflict: ${run.pipeline}`);
    }

    const runResult = db.prepare(`
      UPDATE pipeline_runs
      SET status = 'ready', briefing_path = ?, error = NULL
      WHERE run_id = ? AND status = 'staging'
    `).run(briefingPath, run.runId);
    if (runResult.changes !== 1) {
      throw new Error(`Pipeline run commit conflict: ${run.runId}`);
    }
    return publicRun(loadRunRow(db, run.runId));
  })();
}

export function failPipelineRun(db, runId, error, options = {}) {
  if (typeof runId !== "string" || runId.length === 0) throw new TypeError("runId is required");
  const now = normalizeNow(options.now);
  const message = String(error?.message || error || "pipeline run failed").slice(0, 4000);
  const result = db.prepare(`
    UPDATE pipeline_runs
    SET status = 'failed', completed_at = ?, error = ?
    WHERE run_id = ? AND status = 'staging'
  `).run(now, message, runId);
  if (result.changes !== 1) {
    const existing = loadRunRow(db, runId);
    if (!existing) throw new Error(`Pipeline run not found: ${runId}`);
    return publicRun(existing);
  }
  return publicRun(loadRunRow(db, runId));
}

export function markPipelineRunCompleted(db, runId, options = {}) {
  if (typeof runId !== "string" || runId.length === 0) throw new TypeError("runId is required");
  const now = normalizeNow(options.now);
  const result = db.prepare(`
    UPDATE pipeline_runs
    SET status = 'completed', completed_at = ?
    WHERE run_id = ? AND status = 'ready'
  `).run(now, runId);
  if (result.changes !== 1) {
    const existing = loadRunRow(db, runId);
    if (!existing) throw new Error(`Pipeline run not found: ${runId}`);
    if (existing.status === "completed") return publicRun(existing);
    throw new Error(`Pipeline run is not ready: ${runId}`);
  }
  return publicRun(loadRunRow(db, runId));
}

export function recoverStalePipelineRuns(db, { olderThanMs, now, pipeline = null } = {}) {
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
    throw new TypeError("olderThanMs must be a non-negative number");
  }
  const nowValue = normalizeNow(now);
  const nowEpoch = toEpoch(nowValue);
  if (nowEpoch === null) throw new TypeError("now must be a valid timestamp");
  if (pipeline !== null) validatePipeline(pipeline);
  let recovered = 0;
  db.transaction(() => {
    const rows = db.prepare(`SELECT run_id, created_at FROM pipeline_runs
      WHERE status = 'staging' AND (? IS NULL OR pipeline = ?)
    `).all(pipeline, pipeline);
    const update = db.prepare(`
      UPDATE pipeline_runs
      SET status = 'failed', completed_at = ?, error = ?
      WHERE run_id = ? AND status = 'staging'
    `);
    for (const row of rows) {
      const createdEpoch = toEpoch(row.created_at);
      if (createdEpoch === null || nowEpoch - createdEpoch < olderThanMs) continue;
      recovered += update.run(
        nowValue,
        `Recovered stale staging run created at ${row.created_at}`,
        row.run_id,
      ).changes;
    }
  })();
  return recovered;
}
