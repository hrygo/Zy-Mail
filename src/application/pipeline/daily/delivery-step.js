/**
 * Delivery step of the daily pipeline: the ready-to-finish projection and the
 * mandatory knowledge-decision gate before configured delivery.
 */
import {
  knowledgeDecisionsRequired, nextKnowledgeRead, runAction,
} from "../../../domain/pipeline/daily-actions.js";

export function createDeliveryStep({
  failure, project, reportView, storedReport, dailyDeliveryAuthorization,
  approvedDailyComponents, dailyDeliveryTargets, dailyDeliveryApprovalHash, contentDigest,
}) {
  function readyForFinish(slot, options, extra = {}, { includeReport = true } = {}) {
    const authorization = dailyDeliveryAuthorization();
    const delivery = options.historical || slot.delivery_block ? [] : approvedDailyComponents(authorization);
    const report = storedReport(slot);
    const required = knowledgeDecisionsRequired(slot, delivery);
    const nextAction = nextKnowledgeRead(slot, required)
      ?? (!report ? runAction(slot, 'finish', { mode: 'report_only' }) : null);
    return reportView(slot, project(slot, { ...extra,
      analysis_hash: slot.analysis_hash,
      ...(report ? { verification: { scope: 'report', ok: true } } : {}),
      knowledge_screening: options.historical ? [] : (slot.knowledge_screening ?? [])
        .map(({ proposal_id, eligible, reasons }) => ({ proposal_id, eligible, reasons })),
      ...(required.length ? { knowledge_decisions_required: required } : {}),
      allowed_delivery: delivery,
      ...(delivery.length ? { delivery_targets: dailyDeliveryTargets(authorization),
        delivery_authorization_hash: dailyDeliveryApprovalHash(slot, contentDigest(authorization)) } : {}),
      next_action: nextAction,
    }), includeReport ? report : null, options);
  }

  function requireKnowledgeDecisions(slot, decisions, delivery) {
    const required = knowledgeDecisionsRequired(slot, delivery);
    const unread = nextKnowledgeRead(slot, required);
    const submitted = new Map(decisions.map(decision => [decision.proposal_id, decision.decision]));
    if (unread || submitted.size !== required.length || required.some(id =>
      !submitted.has(id) || (slot.knowledge_seen?.[id] === null && submitted.get(id) !== 'skip'))) {
      failure('DAILY_KNOWLEDGE_DECISIONS_REQUIRED', 'Read and decide every eligible knowledge candidate before starting delivery', {
        knowledge_decisions_required: required,
        next_action: unread,
      });
    }
  }

  return { readyForFinish, requireKnowledgeDecisions };
}
