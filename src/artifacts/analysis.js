import { assertContract, validateAnalysisAgainstBriefing } from "../contracts/index.js";

export function validateAnalysis(analysis) {
  return assertContract(analysis?.schema_version===2?'agent-analysis-v2':'agent-analysis-v1', analysis);
}

export function validateAnalysisForBriefing(analysis, briefing, options) {
  return validateAnalysisAgainstBriefing(analysis, briefing, options);
}
