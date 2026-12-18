import assert from "node:assert/strict";
import test from "node:test";

import { deploymentStateForRun } from "../src/services/deploy-state.js";

const date = "2026-09-09";

test("treats a completed entry for another run as stale", () => {
  assert.deepEqual(
    deploymentStateForRun({
      state: { [date]: { status: "done", run_id: "old-run" } },
      date,
      runId: "new-run",
      pipelineRunStatus: "completed",
      artifactReady: true,
    }),
    { decision: "stale", reason: "run_id_mismatch" },
  );
});

test("treats a legacy completed entry without a run id as stale", () => {
  assert.deepEqual(
    deploymentStateForRun({
      state: { [date]: { status: "done" } },
      date,
      runId: "current-run",
      pipelineRunStatus: "completed",
      artifactReady: true,
    }),
    { decision: "stale", reason: "missing_run_id" },
  );
});

test("does not report already done while current artifacts are incomplete", () => {
  assert.deepEqual(
    deploymentStateForRun({
      state: { [date]: { status: "done", run_id: "current-run" } },
      date,
      runId: "current-run",
      pipelineRunStatus: "completed",
      artifactReady: false,
    }),
    { decision: "stale", reason: "artifacts_incomplete" },
  );
});

test("does not report already done while the pipeline run is not completed", () => {
  assert.deepEqual(
    deploymentStateForRun({
      state: { [date]: { status: "done", run_id: "current-run" } },
      date,
      runId: "current-run",
      pipelineRunStatus: "ready",
      artifactReady: true,
    }),
    { decision: "stale", reason: "pipeline_run_incomplete" },
  );
});

test("reports already done only with matching completed run and artifacts", () => {
  assert.deepEqual(
    deploymentStateForRun({
      state: { [date]: { status: "done", run_id: "current-run" } },
      date,
      runId: "current-run",
      pipelineRunStatus: "completed",
      artifactReady: true,
    }),
    { decision: "already_done", reason: "matching_completed_run" },
  );
});

test("reports not done when no date entry exists", () => {
  assert.deepEqual(
    deploymentStateForRun({
      state: {},
      date,
      runId: "current-run",
      pipelineRunStatus: "ready",
      artifactReady: false,
    }),
    { decision: "not_done", reason: "no_completed_entry" },
  );
});
