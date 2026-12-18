import { existsSync, readFileSync } from "node:fs";

import { assertContract, validateAnalysisAgainstBriefing } from "../contracts/index.js";
import { buildActionItems } from "../artifacts/index.js";
import { paths as defaultPaths } from "../paths.js";
import { cstDateFromTimestamp } from "../util.js";
import { readPipelineRun } from "./pipeline-cursor.js";
import { readPipelineEvents } from "./pipeline-telemetry.js";
import { assertDailyAnalysisPack } from "./daily-analysis-pack.js";
import { dailyWorkflowRunPaths, workflowDateFromRun } from "./daily-workflow-state.js";
import {
  listRunMarkdown,
  readArtifactManifest,
  loadDeclaredAnalysisContext,
  assertManifestAnalysis,
} from "./pipeline-artifacts.js";

function detail(error) {
  const base = String(error?.message || error || "verification failed");
  const details = Array.isArray(error?.data?.details)
    ? error.data.details
      .slice(0, 3)
      .map((item) => [item?.instancePath, item?.message].filter(Boolean).join(" "))
      .filter(Boolean)
      .join("; ")
    : "";
  return `${base}${details ? ` (${details})` : ""}`
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

function readJson(filePath, label) {
  if (!existsSync(filePath)) throw new Error(`${label} is missing`);
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`${label} is invalid: ${error.message}`);
  }
}

function check(checks, name, ok, message = "") {
  checks.push({
    name,
    status: ok ? "ready" : "failed",
    ...(!ok && message ? { message } : {}),
  });
  return ok;
}

function validateScaffold(scaffold, briefing) {
  if (!scaffold || typeof scaffold !== "object") throw new Error("analysis scaffold must be an object");
  if (scaffold.schema_version !== (briefing.analysis_contract==='agent-analysis-v2'?2:1) || scaffold.kind !== "agent-analysis-scaffold"
    || scaffold.source !== "briefing-v2") {
    throw new Error("analysis scaffold identity is invalid");
  }
  if (scaffold.pipeline !== briefing.pipeline || scaffold.run_id !== briefing.run_id) {
    throw new Error("analysis scaffold identity does not match briefing");
  }
  if (JSON.stringify(scaffold.cursor) !== JSON.stringify(briefing.cursor)) {
    throw new Error("analysis scaffold cursor does not match briefing");
  }
  if (JSON.stringify(scaffold.counts) !== JSON.stringify({
    total: briefing.emails.length,
    p0: briefing.emails.filter((email) => email.level === "P0").length,
    p1: briefing.emails.filter((email) => email.level === "P1").length,
    p2: briefing.emails.filter((email) => email.level === "P2").length,
  })) {
    throw new Error("analysis scaffold counts do not match briefing");
  }
  if (!Array.isArray(scaffold.messages)) throw new Error("analysis scaffold messages must be an array");
  const expectedIds = briefing.emails.map((email) => email.message_id);
  const actualIds = scaffold.messages.map((message) => message?.message_id);
  if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) {
    throw new Error("analysis scaffold message coverage does not match briefing");
  }
  return scaffold;
}

function verifyDeployState(filePath, date, runId) {
  const state = readJson(filePath, "deploy-state.json");
  const entry = state?.[date];
  if (entry?.status !== "done") throw new Error(`deploy state is not done for ${date}`);
  if (entry.run_id !== runId) throw new Error("deploy state run_id does not match briefing");
  return entry;
}

/**
 * Verify one local daily run without reading mail bodies or contacting a
 * provider. The returned checks are intentionally metadata-only so an Agent
 * can report an actionable result without another exploratory DB query.
 */
export function verifyDailyRun({
  db,
  runId,
  runtimePaths,
  requireDeploy = false,
  requireMarkdown,
} = {}) {
  const checks = [];
  if (!db) throw new TypeError("db is required");
  if (typeof runId !== "string" || runId.trim() === "") throw new TypeError("runId is required");
  const resolvedRuntimePaths = runtimePaths
    ?? (workflowDateFromRun(runId) ? dailyWorkflowRunPaths(runId) : defaultPaths);

  const run = readPipelineRun(db, runId);
  if (!run) {
    check(checks, "pipeline_run", false, `Pipeline run not found: ${runId}`);
    return { ok: false, run_id: runId, pipeline: "daily", require_deploy: requireDeploy, checks };
  }
  check(checks, "pipeline_run", run.pipeline === "daily", "run pipeline must be daily");
  const emptyWindow = run.inputCount === 0;
  const deployableStatus = requireDeploy
    ? (emptyWindow ? ["ready", "completed"] : ["completed"])
    : ["ready", "completed"];
  check(checks, "pipeline_status", deployableStatus.includes(run.status),
    `unexpected run status: ${run.status}`);
  const runResult = {
    run_id: run.runId,
    pipeline: run.pipeline,
    run_status: run.status,
    require_deploy: requireDeploy,
    checks,
  };

  let briefing;
  try {
    briefing = readJson(resolvedRuntimePaths.agentBrief, "briefing-v2");
    assertContract("briefing-v2", briefing);
    check(checks, "briefing_contract", true);
  } catch (error) {
    check(checks, "briefing_contract", false, detail(error));
    return { ok: false, ...runResult };
  }

  const matchesRun = run.pipeline === "daily" && briefing.run_id === run.runId
    && briefing.pipeline === "daily"
    && briefing.cursor?.start_exclusive === run.startIndex
    && briefing.cursor?.end_inclusive === run.endIndex
    && briefing.emails.length === run.inputCount;
  if (!check(checks, "briefing_identity", matchesRun, "briefing identity, cursor or count does not match pipeline run")) {
    return { ok: false, ...runResult };
  }

  let analysis = null;
  let analysisOptions={};
  try {
    analysis = readJson(resolvedRuntimePaths.agentAnalysis, "agent-analysis-v1");
    analysisOptions=loadDeclaredAnalysisContext({paths:resolvedRuntimePaths,runId,analysis,briefing});
    validateAnalysisAgainstBriefing(analysis, briefing,analysisOptions);
    check(checks, "analysis_contract_and_coverage", true);
  } catch (error) {
    analysis = null;
    check(checks, "analysis_contract_and_coverage", false, detail(error));
  }

  try {
    const pack = readJson(resolvedRuntimePaths.analysisInput, "analysis-input");
    assertDailyAnalysisPack(pack, briefing);
    check(checks, "analysis_input", true);
  } catch (error) {
    check(checks, "analysis_input", false, detail(error));
  }

  try {
    const scaffold = readJson(resolvedRuntimePaths.analysisScaffold, "analysis-scaffold");
    validateScaffold(scaffold, briefing);
    check(checks, "analysis_scaffold", true);
  } catch (error) {
    check(checks, "analysis_scaffold", false, detail(error));
  }

  let manifest = null;
  try {
    manifest = readArtifactManifest(resolvedRuntimePaths.artifactManifest);
    // A missing manifest is an ordinary state, not an accident: the reader
    // signals it by returning null, and the manifest is optional until the
    // Agent builds artifacts. Dereferencing it raised a TypeError whose text
    // reached the Agent as the reason the check failed — naming an internal
    // slip ("cannot read properties of null") instead of the thing that is
    // actually missing, which is the one fact the caller needs.
    if (!manifest) throw new Error("artifact manifest is missing");
    if(analysis)assertManifestAnalysis(manifest,analysis,analysisOptions);
    if (manifest.run_id !== briefing.run_id || manifest.pipeline !== briefing.pipeline) {
      throw new Error("artifact manifest identity does not match briefing");
    }
    if (JSON.stringify(manifest.cursor) !== JSON.stringify(briefing.cursor)
      || JSON.stringify(manifest.counts) !== JSON.stringify(analysis?.counts)) {
      throw new Error("artifact manifest cursor or counts do not match analysis");
    }
    check(checks, "artifact_manifest", true);
  } catch (error) {
    manifest = null;
    if (emptyWindow && (!resolvedRuntimePaths.artifactManifest || !existsSync(resolvedRuntimePaths.artifactManifest))) {
      check(checks, "artifact_manifest", true, "empty window has no platform artifact manifest");
    } else {
      check(checks, "artifact_manifest", false, detail(error));
    }
  }

  try {
    const actionItems = readJson(resolvedRuntimePaths.actionItems, "action-items.json");
    assertContract("action-items-v1", actionItems);
    if (analysis && JSON.stringify(actionItems) !== JSON.stringify(buildActionItems({ briefing, analysis,...analysisOptions }))) {
      throw new Error("action-items.json does not match analysis");
    }
    check(checks, "action_items", true);
  } catch (error) {
    check(checks, "action_items", false, detail(error));
  }

  if (manifest?.files.feishu_card) {
    try {
      const card = readJson(resolvedRuntimePaths.feishuCard, "feishu-card.json");
      assertContract("feishu-envelope-v2", card);
      if (card.run_id !== briefing.run_id || card.pipeline !== briefing.pipeline) {
        throw new Error("Feishu artifact identity does not match briefing");
      }
      check(checks, "feishu_artifact", true);
    } catch (error) {
      check(checks, "feishu_artifact", false, detail(error));
    }
  } else {
    check(checks, "feishu_artifact", true, "Feishu artifact not requested by manifest");
  }

  const expectedMarkdown = manifest?.files.markdown || [];
  const expectsMarkdown = requireMarkdown ?? expectedMarkdown.length > 0;
  const stagedMarkdown = listRunMarkdown({
    directory: resolvedRuntimePaths.obsidianOut,
    runId: briefing.run_id,
    filenames: expectedMarkdown.length > 0 ? expectedMarkdown : null,
  });
  const archivedMarkdown = listRunMarkdown({
    directory: resolvedRuntimePaths.obsidianArchive,
    runId: briefing.run_id,
    filenames: expectedMarkdown.length > 0 ? expectedMarkdown : null,
  });
  if (requireDeploy) {
    const markdownOk = emptyWindow
      ? stagedMarkdown.length === 0
      : expectsMarkdown
        ? expectedMarkdown.length > 0
          && expectedMarkdown.every((filename) => archivedMarkdown.includes(filename))
          && stagedMarkdown.length === 0
        : expectedMarkdown.length === 0 && stagedMarkdown.length === 0 && archivedMarkdown.length === 0;
    check(checks, "markdown_deployment", markdownOk,
      emptyWindow
        ? "empty window has no Markdown deployment"
        : expectsMarkdown
          ? "expected Markdown is not fully archived"
          : "Obsidian digest is disabled but Markdown was produced");
  } else {
    const useArchive = requireMarkdown === undefined && run.status === "completed";
    const markdownFiles = useArchive ? archivedMarkdown : stagedMarkdown;
    const markdownOk = emptyWindow
      ? stagedMarkdown.length === 0
      : expectsMarkdown
        ? expectedMarkdown.length > 0 && expectedMarkdown.every((filename) => markdownFiles.includes(filename))
        : expectedMarkdown.length === 0 && stagedMarkdown.length === 0 && (!useArchive || archivedMarkdown.length === 0);
    check(checks, "markdown_staging", markdownOk,
      emptyWindow
        ? "empty window has no staged Markdown"
        : expectsMarkdown
          ? `expected Markdown is not fully ${useArchive ? "archived" : "staged"}`
          : "run declares no Markdown, but Markdown files exist");
  }

  const date = briefing.meta?.date || cstDateFromTimestamp(run.createdAt) || null;
  if (requireDeploy && !emptyWindow) {
    try {
      verifyDeployState(resolvedRuntimePaths.deployState, date, briefing.run_id);
      check(checks, "deploy_state", true);
    } catch (error) {
      check(checks, "deploy_state", false, detail(error));
    }
  } else {
    check(checks, "deploy_state", true, emptyWindow ? "empty window does not require deploy state" : "deployment not required");
  }

  try {
    const events = readPipelineEvents(db, briefing.run_id);
    const eventNames = new Set(events.map((event) => event.event_name));
    const requiredEvents = ["daily_started", "briefing_ready"];
    if (requireDeploy && !emptyWindow) {
      requiredEvents.push("analysis_started", "analysis_completed", "artifacts_built", "deploy_started", "deploy_completed");
    }
    const missing = requiredEvents.filter((name) => !eventNames.has(name));
    check(checks, "pipeline_timeline", missing.length === 0,
      missing.length > 0 ? `missing phase events: ${missing.join(", ")}` : "phase events are present");
  } catch (error) {
    check(checks, "pipeline_timeline", false, detail(error));
  }

  return {
    ok: checks.every((item) => item.status === "ready"),
    ...runResult,
    counts: analysis?.counts || {
      total: briefing.emails.length,
      p0: briefing.emails.filter((email) => email.level === "P0").length,
      p1: briefing.emails.filter((email) => email.level === "P1").length,
      p2: briefing.emails.filter((email) => email.level === "P2").length,
    },
    cursor: briefing.cursor,
    artifacts: {
      staged_markdown: stagedMarkdown,
      archived_markdown: archivedMarkdown,
      expected_markdown: expectedMarkdown,
      feishu: Boolean(manifest?.files.feishu_card),
    },
  };
}

export { validateScaffold };
