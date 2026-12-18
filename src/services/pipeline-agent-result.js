import { isAbsolute, join } from "node:path";

import { createAgentResult } from "../cli/agent-result.js";
import { paths as defaultPaths } from "../paths.js";

const PATH_FIELDS = Object.freeze({
  briefing: "agentBrief",
  analysis: "agentAnalysis",
  output_dir: "obsidianOut",
  archive_dir: "obsidianArchive",
  action_items: "actionItems",
  feishu_card: "feishuCard",
  deploy_state: "deployState",
  analysis_input: "analysisInput",
  analysis_scaffold: "analysisScaffold",
  analysis_context: 'analysisContext',
  analysis_evidence:'analysisEvidence',
  artifact_manifest: "artifactManifest",
});

export const PIPELINE_PATH_REFS = Object.freeze({
  root: "ZYMAIL_HOME",
  briefing: "data/agent-briefing.json",
  briefing_snapshot: "data/obsidian-output/.briefing-snapshot.json",
  analysis: "data/agent-analysis.json",
  output_dir: "data/obsidian-output",
  archive_dir: "data/obsidian-archive",
  action_items: "data/action-items.json",
  feishu_card: "data/feishu-card.json",
  deploy_state: "data/deploy-state.json",
  analysis_input: "data/agent-analysis-input.json",
  analysis_scaffold: "data/agent-analysis-scaffold.json",
  analysis_context: 'data/agent-analysis-context.json',
  analysis_evidence:'data/agent-analysis-evidence.json',
  artifact_manifest: "data/agent-artifact-manifest.json",
});

function pathValue(runtimePaths, field, property) {
  const value = runtimePaths?.[property];
  if (typeof value !== "string" || !value || !isAbsolute(value)) {
    throw new TypeError(`runtime path ${field} must be an absolute path`);
  }
  return value;
}

export function buildPipelinePathData(runtimePaths = defaultPaths) {
  const absolutePaths = {};
  for (const [field, property] of Object.entries(PATH_FIELDS)) {
    const optional = ['analysis_input','analysis_scaffold','artifact_manifest','analysis_context','analysis_evidence'].includes(field);
    if (optional && runtimePaths?.[property] == null) continue;
    absolutePaths[field] = pathValue(runtimePaths, field, property);
  }
  absolutePaths.briefing_snapshot = join(absolutePaths.output_dir, ".briefing-snapshot.json");
  const pathRefs = { ...PIPELINE_PATH_REFS };
  if (!absolutePaths.analysis_input) delete pathRefs.analysis_input;
  if (!absolutePaths.analysis_scaffold) delete pathRefs.analysis_scaffold;
  if (!absolutePaths.analysis_context) delete pathRefs.analysis_context;
  if (!absolutePaths.analysis_evidence) delete pathRefs.analysis_evidence;
  if (!absolutePaths.artifact_manifest) delete pathRefs.artifact_manifest;
  return {
    paths: absolutePaths,
    path_refs: pathRefs,
  };
}

function countValue(value, lowerKey, upperKey) {
  if (Number.isInteger(value?.[lowerKey]) && value[lowerKey] >= 0) return value[lowerKey];
  if (Number.isInteger(value?.[upperKey]) && value[upperKey] >= 0) return value[upperKey];
  return null;
}

export function normalizePipelineCounts(value, emails = []) {
  const source = value && typeof value === "object" ? value : {};
  const p0 = countValue(source, "p0", "P0") ?? emails.filter((email) => email?.level === "P0").length;
  const p1 = countValue(source, "p1", "P1") ?? emails.filter((email) => email?.level === "P1").length;
  const p2 = countValue(source, "p2", "P2") ?? emails.filter((email) => email?.level === "P2").length;
  const total = Number.isInteger(source.total) && source.total >= 0
    ? source.total
    : emails.length > 0 ? emails.length : p0 + p1 + p2;
  return { total, p0, p1, p2 };
}

function pipelineCursor({ run, briefing }) {
  if (briefing?.cursor && Number.isInteger(briefing.cursor.start_exclusive)
    && Number.isInteger(briefing.cursor.end_inclusive)) {
    return {
      start_exclusive: briefing.cursor.start_exclusive,
      end_inclusive: briefing.cursor.end_inclusive,
      committed: briefing.cursor.committed === true,
    };
  }
  if (!run || !Number.isInteger(run.startIndex) || !Number.isInteger(run.endIndex)) return null;
  return {
    start_exclusive: run.startIndex,
    end_inclusive: run.endIndex,
    committed: run.status === "ready" || run.status === "completed",
  };
}

export function buildPipelineResultData({
  phase = "unknown",
  run = null,
  briefing = null,
  counts = null,
  steps = [],
  runtimePaths = defaultPaths,
  extraData = {},
} = {}) {
  const emails = Array.isArray(briefing?.emails) ? briefing.emails : [];
  const runId = briefing?.run_id || run?.runId || null;
  const result = {
    ...extraData,
    pipeline: "daily",
    phase,
    ...buildPipelinePathData(runtimePaths),
    run_id: runId,
    analysis_contract:briefing?.analysis_contract||'agent-analysis-v1',
    cursor: pipelineCursor({ run, briefing }),
    counts: normalizePipelineCounts(counts || briefing?.level_counts, emails),
    steps: Array.isArray(steps) ? steps : [],
  };
  if (Array.isArray(briefing?.dates)) result.date_count = briefing.dates.length;
  if (Array.isArray(briefing?.threads)) result.thread_count = briefing.threads.length;
  if (typeof briefing?.meta?.date === 'string') result.report_date = briefing.meta.date;
  return result;
}

export function createPipelineAgentResult({
  command,
  status = "ready",
  code,
  message,
  phase = "unknown",
  run = null,
  briefing = null,
  counts = null,
  steps = [],
  runtimePaths = defaultPaths,
  nextAction = null,
  sideEffects = {},
  retryable,
  warnings = [],
  extraData = {},
} = {}) {
  return createAgentResult({
    command,
    status,
    code,
    message,
    data: buildPipelineResultData({
      phase,
      run,
      briefing,
      counts,
      steps,
      runtimePaths,
      extraData,
    }),
    nextAction: nextAction?.code === 'ANALYZE_BRIEFING'
      ? { ...nextAction, analysis_read: 'pipeline analysis-read' } : nextAction,
    sideEffects,
    retryable,
    warnings,
  });
}
