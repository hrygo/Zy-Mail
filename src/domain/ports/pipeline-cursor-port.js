import { definePort } from "./contract.js";

/**
 * PipelineCursorPort — driven port for the two independent pipeline cursors
 * (`patrol` and `daily`) and their run records. A cursor is committed only
 * after its artifact has been written atomically.
 *
 * @typedef {object} PipelineCursor
 * @property {"patrol"|"daily"} pipeline
 * @property {number} committedIndex
 * @property {string|null} lastRunId
 * @property {string|null} lastSuccessAt
 * @property {string} updatedAt
 *
 * @typedef {object} PipelineRun
 * @property {string} runId
 * @property {"patrol"|"daily"} pipeline
 * @property {number} startIndex
 * @property {number} endIndex
 * @property {number} inputCount
 * @property {"staging"|"ready"|"completed"|"failed"} status
 * @property {string|null} briefingPath
 * @property {string} createdAt
 * @property {string|null} completedAt
 * @property {string|null} error
 *
 * @typedef {object} PipelineCursorPortContract
 * @property {(pipeline: "patrol"|"daily", options?: { required?: boolean }) => Promise<PipelineCursor|null>} readCursor
 * @property {(runId: string) => Promise<PipelineRun|null>} readRun
 * @property {(pipeline: "patrol"|"daily") => Promise<PipelineRun|null>} readStagingRun
 * @property {(pipeline: "patrol"|"daily", options?: { runId?: string, now?: string, maxEndIndex?: number }) => Promise<PipelineRun>} beginRun
 * @property {(run: PipelineRun, options?: { now?: string, briefingPath?: string }) => Promise<PipelineCursor>} commitRun
 * @property {(runId: string, error: unknown, options?: { now?: string }) => Promise<PipelineRun>} failRun
 * @property {(runId: string, options?: { now?: string, briefingPath?: string }) => Promise<PipelineRun>} markRunCompleted
 * @property {(options: { olderThanMs: number, now?: string, pipeline?: "patrol"|"daily"|null }) => Promise<{ recovered: number }>} recoverStaleRuns
 */
export const PipelineCursorPort = definePort("PipelineCursorPort", [
  "readCursor",
  "readRun",
  "readStagingRun",
  "beginRun",
  "commitRun",
  "failRun",
  "markRunCompleted",
  "recoverStaleRuns",
]);
