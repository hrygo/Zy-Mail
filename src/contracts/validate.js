import { dailyContextTaskCandidates } from '../services/daily-context-candidates.js';
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CONTRACT_ROOT = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export const CONTRACT_AJV_OPTIONS = Object.freeze({ allErrors: true, strict: false, allowUnionTypes: true });
let ajvInstance = null;

function getAjv() {
  if (!ajvInstance) {
    const ajvModule = require("ajv/dist/2020.js");
    const Ajv2020 = ajvModule.default ?? ajvModule;
    ajvInstance = new Ajv2020(CONTRACT_AJV_OPTIONS);
  }
  return ajvInstance;
}

export class ContractValidationError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = "ContractValidationError";
    this.code = "CONTRACT_VALIDATION_FAILED";
    this.data = { details };
  }
}

const validators = new Map();

const OPENAPI_CONTRACT_SCHEMA = {
  type: "object",
  additionalProperties: true,
  required: ["openapi", "info", "paths", "components"],
  properties: {
    openapi: { const: "3.1.0" },
    info: {
      type: "object",
      required: ["title", "version"],
      properties: {
        title: { type: "string", minLength: 1 },
        version: { type: "string", pattern: "^\\d+\\.\\d+$" },
      },
    },
    paths: { type: "object" },
    components: { type: "object" },
  },
};

const CONTRACT_FILES = Object.freeze({
  "command-result-v1": "command-result-v1.schema.json",
  "briefing-v2": "briefing-v2.schema.json",
  "agent-analysis-v1": "agent-analysis-v1.schema.json",
  'agent-analysis-v2':'agent-analysis-v2.schema.json',
  'daily-analysis-context-v1':'daily-analysis-context-v1.schema.json',
  'daily-semantic-packet-v1':'daily-semantic-packet-v1.schema.json',
  'daily-semantic-decision-v1':'daily-semantic-decision-v1.schema.json',
  "feishu-envelope-v2": "feishu-envelope-v2.schema.json",
  "action-items-v1": "action-items-v1.schema.json",
  "skill-manifest-v1": "skill-manifest-v1.schema.json",
  "workspace-api-v1": "workspace-api-v1.openapi.json",
  "workspace-domain-v1": "workspace-domain-v1.schema.json",
  "knowledge-fact-registry-v1": "knowledge-fact-registry-v1.schema.json",
  "workspace-job-v1": "workspace-job-v1.schema.json",
  "local-session-v1": "local-session-v1.schema.json",
  "knowledge-candidate-proposal-batch-v1": "knowledge-candidate-proposal-batch-v1.schema.json",
  "candidate-evaluation-v1": "candidate-evaluation-v1.schema.json",
  "workspace-delivery-v1": "workspace-delivery-v1.schema.json",
  "workspace-retrieval-v1": "workspace-retrieval-v1.schema.json",
  "retrieval-trace-v1": "workspace-retrieval-v1.schema.json",
  "workspace-projection-v1": "workspace-projection-v1.schema.json",
  "auto-apply-shadow-v1": "auto-apply-shadow-v1.schema.json",
  "workspace-capability-v1": "capability-switch-v1.schema.json",
  "capability-switch-v1": "capability-switch-v1.schema.json",
  "workspace-capability-switch-v1": "capability-switch-v1.schema.json",
  "recipient-policy-v1": "recipient-policy.schema.json",
  "private-policy-manifest-v1": "private-policy-manifest.schema.json",
  "product-profile-v1": "product-profile.schema.json",
  "today-focus-v1": "today-focus-v1.schema.json",
  "deep-link-v1": "deep-link-v1.schema.json",
  "forge-integration-v1": "forge-integration-v1.schema.json",
  "desktop-ipc-v1": "desktop-ipc-v1.schema.json",
});

function schemaFor(name) {
  const file = CONTRACT_FILES[name];
  if (!file) throw new TypeError(`Unknown contract: ${String(name)}`);
  // Every Agent invocation may write an envelope, including startup errors.
  if (name === "command-result-v1") return require("./generated/command-result-v1.cjs");
  if (!validators.has(name)) {
    const schema = name === "workspace-api-v1"
      ? OPENAPI_CONTRACT_SCHEMA
      : JSON.parse(readFileSync(join(CONTRACT_ROOT, "..", "..", "contracts", file), "utf8"));
    validators.set(name, getAjv().compile(schema));
  }
  return validators.get(name);
}

function safeDetails(errors) {
  return (errors || []).map((error) => ({
    instancePath: error.instancePath || "",
    schemaPath: error.schemaPath || "",
    keyword: error.keyword || "",
    message: error.message || "invalid value",
  }));
}

function assertBriefingInvariants(value) {
  const cursor = value.cursor;
  if (cursor.start_exclusive > cursor.end_inclusive) {
    throw new ContractValidationError("Briefing cursor window is invalid", [{
      instancePath: "/cursor",
      keyword: "window",
      message: "start_exclusive must be <= end_inclusive",
    }]);
  }
  if (value.new_count !== undefined && value.new_count !== value.emails.length) {
    throw new ContractValidationError("Briefing count does not match emails", [{
      instancePath: "/new_count",
      keyword: "count",
      message: "new_count must equal emails.length",
    }]);
  }
  const outside = value.emails.findIndex((email) => (
    email.mail_index <= cursor.start_exclusive || email.mail_index > cursor.end_inclusive
  ));
  if (outside >= 0) {
    throw new ContractValidationError("Briefing email is outside the cursor window", [{
      instancePath: `/emails/${outside}/mail_index`,
      keyword: "cursor",
      message: "mail_index is outside the committed cursor window",
    }]);
  }
}

export function validateContract(name, value) {
  const validate = schemaFor(name);
  if (!validate(value)) return { valid: false, errors: safeDetails(validate.errors) };
  return { valid: true, value };
}

export function assertContract(name, value) {
  const result = validateContract(name, value);
  if (!result.valid) {
    throw new ContractValidationError(`Invalid ${name} contract`, result.errors);
  }
  if (name === "briefing-v2") assertBriefingInvariants(value);
  return value;
}

function identitySet(briefing) {
  return new Set((briefing.emails || []).map((email) => email.message_id));
}

function mismatch(message, instancePath, reason) {
  const error = new Error(message);
  error.code = "ANALYSIS_IDENTITY_MISMATCH";
  error.data = { details: [{ instancePath, keyword: "identity", message: "value is not present in briefing",
    ...(reason ? { reason } : {}) }] };
  return error;
}

function coverageFailure(missingMessageIds, duplicateMessageIds) {
  const error = new Error("Analysis messages must cover each briefing email exactly once");
  error.code = "ANALYSIS_MESSAGE_COVERAGE_FAILED";
  error.data = {
    missing_message_ids: missingMessageIds,
    duplicate_message_ids: duplicateMessageIds,
  };
  return error;
}

function collectActionEvidenceIssues(actions, context, evidenceByRef, readable) {
  const issues = [];
  const tasks = dailyContextTaskCandidates(context);
  for (const [index, action] of actions.entries()) {
    const issue = (field, reason, message) => issues.push({
      instancePath: `/actions/${index}/${field}`, keyword: 'identity', reason, message,
    });
    const checkReferences = (refs, field) => {
      if (refs.some(ref => evidenceByRef.get(ref)?.message_id !== action.message_id))
        issue(field, 'ACTION_EVIDENCE_WRONG_SOURCE', 'Use evidence from the action’s mail in this run');
      else if (refs.some(ref => !readable.has(ref)))
        issue(field, 'ACTION_EVIDENCE_UNREAD', 'Read the evidence from the action’s mail');
    };
    const { responsibility, evidence_refs, disposition, deadline, deadline_sources } = action;
    checkReferences(evidence_refs, 'evidence_refs');
    if (disposition === 'create' || disposition === 'relate') {
      if (!responsibility) issue('responsibility', 'ACTION_RESPONSIBILITY_REQUIRED', 'Provide the evidenced responsibility');
      if (!action.outcome?.trim()) issue('outcome', 'ACTION_OUTCOME_REQUIRED', 'Provide the concrete outcome');
      if (!evidence_refs.length) issue('evidence_refs', 'ACTION_EVIDENCE_REQUIRED', 'Provide at least one read reference');
      if (responsibility && (!responsibility.evidence_refs.length
        || responsibility.evidence_refs.some(ref => !evidence_refs.includes(ref))))
        issue('responsibility/evidence_refs', 'ACTION_RESPONSIBILITY_EVIDENCE_REQUIRED',
          'Include the responsibility references in the action’s evidence list');
    }
    if (disposition === 'create' && action.existing_action !== null)
      issue('existing_action', 'ACTION_EXISTING_TASK_UNEXPECTED', 'A new action has no existing task');
    if (disposition === 'relate' && !tasks.some(task =>
      task.action_id === action.existing_action?.action_id && task.version === action.existing_action?.version))
      issue('existing_action', 'ACTION_TASK_CONTEXT_VERSION_REQUIRED', 'Use the matching task ID and version from this run');
    for (const [sourceIndex, source] of deadline_sources.entries()) {
      checkReferences([source.ref_id], `deadline_sources/${sourceIndex}/ref_id`);
      if (!isCalendarDate(source.date))
        issue(`deadline_sources/${sourceIndex}/date`, 'ACTION_DEADLINE_INVALID', 'Use a real calendar date');
    }
    if (!deadline) continue;
    if (!isCalendarDate(deadline) || !deadline_sources.some(source => source.date === deadline))
      issue('deadline', 'ACTION_DEADLINE_SOURCE_REQUIRED', 'Use a calendar date backed by a deadline source');
    const scopeDates = new Map();
    for (const { role, applies_to, date } of deadline_sources) {
      const key = `${role}\0${applies_to}`;
      if (!scopeDates.has(key)) scopeDates.set(key, new Set());
      scopeDates.get(key).add(date);
    }
    if ([...scopeDates.values()].some(dates => dates.size > 1))
      issue('deadline', 'ACTION_DEADLINE_CONFLICT_REQUIRES_NULL', 'Leave conflicting deadlines unresolved');
  }
  return issues;
}

function actionEvidenceMismatch(issues) {
  const error = new Error('Action decisions do not match the available evidence');
  error.code = 'ANALYSIS_IDENTITY_MISMATCH';
  error.data = { details: issues.slice(0, 12) };
  return error;
}

export function validateAnalysisAgainstBriefing(analysis, briefing, {context,evidence} = {}) {
  assertContract("briefing-v2", briefing);
  assertContract(analysis?.schema_version===2?'agent-analysis-v2':'agent-analysis-v1', analysis);
  if(briefing.analysis_contract==='agent-analysis-v2'&&analysis.schema_version!==2)throw mismatch('This run requires analysis v2','/schema_version');
  if (analysis.pipeline !== briefing.pipeline) {
    throw mismatch("Analysis pipeline does not match briefing", "/pipeline");
  }
  if (analysis.run_id !== briefing.run_id) {
    throw mismatch("Analysis run_id does not match briefing", "/run_id");
  }

  const emails = briefing.emails || [];
  const ids = identitySet(briefing);
  const levels = emails.reduce((counts, email) => {
    counts[email.level.toLowerCase()] += 1;
    return counts;
  }, { p0: 0, p1: 0, p2: 0 });
  const expectedCounts = { total: emails.length, ...levels };
  if (Object.entries(expectedCounts).some(([key, value]) => analysis.counts[key] !== value)) {
    const error = new Error("Analysis counts do not match briefing");
    error.code = "ANALYSIS_COUNT_MISMATCH";
    error.data = { expected: expectedCounts };
    throw error;
  }

  const analyzedIds = new Map();
  for (const [index, message] of analysis.messages.entries()) {
    if (!ids.has(message.message_id)) throw mismatch("Analysis message is not in briefing", `/messages/${index}/message_id`);
    analyzedIds.set(message.message_id, (analyzedIds.get(message.message_id) || 0) + 1);
  }
  const missingMessageIds = emails
    .map((email) => email.message_id)
    .filter((messageId) => !analyzedIds.has(messageId));
  const duplicateMessageIds = [...analyzedIds.entries()]
    .filter(([, count]) => count > 1)
    .map(([messageId]) => messageId);
  if (missingMessageIds.length > 0 || duplicateMessageIds.length > 0) {
    throw coverageFailure(missingMessageIds, duplicateMessageIds);
  }
  for (const [index, action] of analysis.actions.entries()) {
    const email = emails.find((candidate) => candidate.message_id === action.message_id);
    if (!email) throw mismatch("Action item message is not in briefing", `/actions/${index}/message_id`);
    if (!["P0", "P1"].includes(email.level)) {
      const error = new Error("Only P0/P1 messages may produce action items");
      error.code = "ANALYSIS_ACTION_PROVENANCE_FAILED";
      error.data = { details: [{ instancePath: `/actions/${index}/message_id`, keyword: "provenance", message: "action source must be P0 or P1" }] };
      throw error;
    }
    if (/^(?:follow up|handle this|reply or process this email|todo|tbd)$/i.test(action.description.trim())) {
      const error = new Error("Action item description is too generic");
      error.code = "ANALYSIS_ACTION_DESCRIPTION_INVALID";
      error.data = { details: [{ instancePath: `/actions/${index}/description`, keyword: "description", message: "description must be concrete" }] };
      throw error;
    }
  }
  if (analysis.schema_version === 2) {
    if (!context || !evidence || context.run_id !== briefing.run_id || evidence.run_id !== briefing.run_id
      || analysis.context_fingerprint !== context.fingerprint)
      throw mismatch('Matching run context and evidence are required', '/context_fingerprint');
    for (const [index, message] of analysis.messages.entries()) {
      const email = emails[index];
      if (['message_id', 'mail_index', 'level', 'subject'].some(key => message[key] !== email[key]))
        throw mismatch('Ordered message identity changed', `/messages/${index}`);
    }
    const evidenceByRef = new Map((evidence.refs || []).map(ref => [ref.ref_id, ref]));
    const readable = new Set((evidence.refs || []).filter(ref =>
      ref.read_ranges?.some(range => range.end > range.start)).map(ref => ref.ref_id));
    const actionIssues = collectActionEvidenceIssues(analysis.actions, context, evidenceByRef, readable);
    const inputIssues = actionIssues.filter(issue => issue.reason !== 'ACTION_EVIDENCE_UNREAD');
    if (inputIssues.length) throw actionEvidenceMismatch(inputIssues);

    const proposals = new Set();
    let unreadProposalPath = null;
    for (const [proposalIndex, { proposal_id, evidence_refs }] of analysis.knowledge_proposals.entries()) {
      if (proposals.has(proposal_id)) throw mismatch('Duplicate proposal id',
        `/knowledge_proposals/${proposalIndex}/proposal_id`, 'KNOWLEDGE_PROPOSAL_ID_DUPLICATE');
      proposals.add(proposal_id);
      const path = `/knowledge_proposals/${proposalIndex}/evidence_refs`;
      if (!evidence_refs.length) throw mismatch('Knowledge proposal requires read evidence', path, 'KNOWLEDGE_EVIDENCE_REQUIRED');
      if (evidence_refs.some(ref => !evidenceByRef.has(ref)))
        throw mismatch('Reference does not belong to this run', path, 'KNOWLEDGE_EVIDENCE_UNKNOWN');
      if (!unreadProposalPath && evidence_refs.some(ref => !readable.has(ref))) unreadProposalPath = path;
    }
    if (actionIssues.length) throw actionEvidenceMismatch(actionIssues);
    if (unreadProposalPath) throw mismatch('Reference was not read in this run', unreadProposalPath, 'KNOWLEDGE_EVIDENCE_UNREAD');
  }
  return analysis;
}

function isCalendarDate(value){const date=new Date(`${value}T00:00:00Z`);return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===value;}

export { CONTRACT_FILES };
