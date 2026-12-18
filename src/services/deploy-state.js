/**
 * Decide whether a date-keyed deploy state can be reused for one exact run.
 *
 * The state file is retained as a backwards-compatible date map, but a
 * completed entry is only idempotent when its run and completion evidence
 * match the current deployment context.
 */
export function deploymentStateForRun({
  state = {},
  date,
  runId,
  pipelineRunStatus,
  artifactReady = false,
} = {}) {
  const entry = state?.[date];
  if (entry?.status !== "done") {
    return { decision: "not_done", reason: "no_completed_entry" };
  }
  if (!entry.run_id) {
    return { decision: "stale", reason: "missing_run_id" };
  }
  if (entry.run_id !== runId) {
    return { decision: "stale", reason: "run_id_mismatch" };
  }
  if (pipelineRunStatus !== "completed") {
    return { decision: "stale", reason: "pipeline_run_incomplete" };
  }
  if (artifactReady !== true) {
    return { decision: "stale", reason: "artifacts_incomplete" };
  }
  return { decision: "already_done", reason: "matching_completed_run" };
}
