export {
  CONTRACT_FILES,
  ContractValidationError,
  assertContract,
  validateAnalysisAgainstBriefing,
  validateContract,
} from "./validate.js";

const CONTRACT_VERSIONS = Object.freeze({
  "command-result-v1": "1.0",
  "briefing-v2": "2.0",
  "agent-analysis-v1": "1.0",
  'agent-analysis-v2':'2.0',
  'daily-analysis-context-v1':'1.0',
  'daily-semantic-packet-v1':'1.0',
  'daily-semantic-decision-v1':'1.0',
  "feishu-envelope-v2": "2.0",
  "action-items-v1": "1.0",
  "skill-manifest-v1": "1.0",
  "workspace-api-v1": "1.0",
  "workspace-domain-v1": "1.0",
  "knowledge-fact-registry-v1": "1.0",
  "workspace-job-v1": "1.0",
  "local-session-v1": "1.0",
  "knowledge-candidate-proposal-batch-v1": "1.0",
  "candidate-evaluation-v1": "1.0",
  "workspace-delivery-v1": "1.0",
  "workspace-retrieval-v1": "1.0",
  "retrieval-trace-v1": "1.0",
  "workspace-projection-v1": "1.0",
  "auto-apply-shadow-v1": "1.0",
  "workspace-capability-v1": "1.0",
  "capability-switch-v1": "1.0",
  "workspace-capability-switch-v1": "1.0",
  "recipient-policy-v1": "1.0",
  "private-policy-manifest-v1": "1.0",
  "product-profile-v1": "1.0",
  "today-focus-v1": "1.0",
  "deep-link-v1": "1.0",
  "forge-integration-v1": "1.0",
  "desktop-ipc-v1": "1.0",
  "native-notification-v1": "1.0",
});

export function contractVersion(name) {
  const value = CONTRACT_VERSIONS[name];
  if (!value) throw new TypeError(`Unknown contract: ${String(name)}`);
  return value;
}

export { CONTRACT_VERSIONS };
