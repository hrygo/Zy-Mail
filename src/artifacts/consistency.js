import { assertContract, validateAnalysisAgainstBriefing } from "../contracts/index.js";
import { briefingCounts } from "./briefing.js";
import { buildActionItems } from "./builders.js";

function fail(message, details = {}) {
  const error = new Error(message);
  error.code = "ARTIFACT_CONSISTENCY_FAILED";
  error.data = { details };
  throw error;
}

export function assertArtifactConsistency({
  briefing,
  analysis,
  context,
  evidence,
  markdown = null,
  feishu = null,
  actionItems = [],
  requireMarkdown = true,
} = {}) {
  validateAnalysisAgainstBriefing(analysis, briefing,{context,evidence});
  assertContract("action-items-v1", actionItems);
  if (feishu) assertContract("feishu-envelope-v2", feishu);
  const runId = briefing.run_id;
  if (briefing.emails.length === 0) {
    if (markdown || feishu || actionItems.length > 0) fail("Empty briefing must not produce platform artifacts");
    return true;
  }
  if (requireMarkdown) {
    if (!markdown || typeof markdown !== "object" || markdown.run_id !== runId) fail("Markdown artifact run_id does not match briefing");
    if (markdown.pipeline !== briefing.pipeline) fail("Markdown artifact pipeline does not match briefing");
    if (JSON.stringify(markdown.counts) !== JSON.stringify(briefingCounts(briefing))) fail("Markdown counts do not match briefing");
  } else if (markdown) {
    fail("Markdown artifact must not be built when the daily Obsidian digest is disabled");
  }
  if (!feishu || feishu.run_id !== runId || feishu.pipeline !== briefing.pipeline) fail("Feishu artifact identity does not match briefing");
  if (JSON.stringify(feishu.counts) !== JSON.stringify(analysis.counts)) fail("Feishu counts do not match analysis");
  const expectedActionItems = buildActionItems({ briefing, analysis, context, evidence });
  if (JSON.stringify(actionItems) !== JSON.stringify(expectedActionItems)) fail("Action items do not match analysis");
  const ids = new Set(briefing.emails.map((email) => email.message_id));
  const actionIds = new Set(analysis.actions.map((action) => action.message_id));
  for (const entry of actionItems) {
    if (!ids.has(entry.message_id) || !actionIds.has(entry.message_id)) fail("Action item identity is outside analysis briefing", { message_id: "not-in-input" });
  }
  return true;
}
