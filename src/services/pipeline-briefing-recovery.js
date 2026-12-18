import { existsSync, readFileSync } from "node:fs";
import { assertContract } from "../contracts/index.js";
import { readPipelineCursor, readPipelineRun } from "./pipeline-cursor.js";
import { cstDateFromTimestamp } from "../util.js";

export function withCommitStatus(briefing, committed) {
  return {
    ...briefing,
    cursor: { ...briefing.cursor, committed },
  };
}

function matchesRun(briefing, { pipeline, run }) {
  if (briefing?.schema_version !== 2
    || briefing.pipeline !== pipeline
    || briefing.source !== "local-db"
    || briefing.run_id !== run.runId
    || briefing.cursor?.start_exclusive !== run.startIndex
    || briefing.cursor?.end_inclusive !== run.endIndex
    || !Array.isArray(briefing.emails)
    || briefing.emails.length !== run.inputCount) {
    return false;
  }

  try {
    assertContract("briefing-v2", withCommitStatus(briefing, true));
    return true;
  } catch {
    return false;
  }
}

function readBriefing(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf-8"));
  } catch {
    return null;
  }
}

export function readPipelineBriefingSnapshot(briefingPath, run) {
  const briefing = readBriefing(briefingPath);
  return matchesRun(briefing, { pipeline: run.pipeline, run }) ? briefing : null;
}

/**
 * Restore the last committed local pipeline run without advancing its cursor.
 *
 * A committed run is the source of truth for its window. If the output file is
 * missing, malformed, legacy-shaped, or belongs to another run, rebuild it
 * from the same local window and write a canonical committed artifact.
 */
export function recoverCommittedBriefing({
  db,
  pipeline,
  briefingPath,
  buildBriefing,
  writeBriefing,
  mirrorBriefings = [],
  reportDate = null,
  acceptsRun = () => true,
  dateFromRun = () => null,
  log = console.log,
}) {
  const cursor = readPipelineCursor(db, pipeline);
  if (!cursor.last_run_id) return null;

  const run = readPipelineRun(db, cursor.last_run_id);
  if (!run || run.pipeline !== pipeline || run.status !== "ready" || !acceptsRun(run)) return null;

  let briefing = readPipelineBriefingSnapshot(briefingPath, run);
  const canRestore = Boolean(briefing);
  // Daily scheduling starts a new window on each report date. An older ready
  // run remains an audit record; only its committed cursor carries forward.
  // A valid snapshot owns the requested report date (including explicit dates).
  // Missing/corrupt snapshots fall back to the run's Shanghai creation date.
  if (reportDate !== null) {
    let savedDate = (canRestore ? briefing.meta?.date : null) || dateFromRun(run);
    if (!savedDate) {
      try { savedDate = cstDateFromTimestamp(run.createdAt); } catch { return null; }
    }
    if (savedDate !== reportDate) return null;
  }
  if (!canRestore) {
    briefing = buildBriefing(run);
    if (!matchesRun(briefing, { pipeline, run })) {
      throw Object.assign(new Error(`The local briefing no longer matches committed ${pipeline} run ${run.runId}`), {
        code: "PIPELINE_WINDOW_MISMATCH",
        run,
      });
    }
  }

  const committed = withCommitStatus(briefing, true);
  assertContract("briefing-v2", committed);
  writeBriefing(briefingPath, committed);
  for (const mirrorPath of mirrorBriefings) writeBriefing(mirrorPath, committed);

  log(`${canRestore ? "Restored" : "Rebuilt"} committed ${pipeline} briefing for run ${run.runId}`);
  return { run, briefing: committed };
}
