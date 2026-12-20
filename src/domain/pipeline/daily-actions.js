/**
 * Daily pipeline action wire rules: deterministic next-action builders,
 * packet continuation, knowledge-read sequencing and delivery hints.
 *
 * Pure rules only (no database, filesystem or legacy imports). The legacy
 * facades src/services/daily-workflow.js and daily-workflow-coordinator.js
 * keep their exported surface and delegate here.
 */
import { COORDINATE_LIMITS, DAILY_HANDOFF_PAGE_BYTES } from './daily-limits.js';

export function next(action, args) {
  return { action, args };
}

export function runAction(slot, action, args = {}) {
  return next(action, { run_id: slot.run_id, ...args });
}

export function targetForNextRead({ action: _action, ...input }) {
  return input;
}

export function pageBytes(input) {
  const requested = input.max_bytes;
  return Number.isSafeInteger(requested) && requested >= 512
    ? Math.min(requested, COORDINATE_LIMITS.maxPacketBytes) : DAILY_HANDOFF_PAGE_BYTES;
}

export function zeroCounts() {
  return { total: 0, p0: 0, p1: 0, p2: 0 };
}

export function stepAction(runId, packetId) {
  return { action: 'coordinate', args: { operation: 'step', run_id: runId, packet_id: packetId } };
}

export function retryStepAction(runId, packetId, limit) {
  const nextLimit = Math.min(COORDINATE_LIMITS.maxPacketBytes, Math.max(limit * 2, 2048));
  if (nextLimit <= limit) return null;
  return { action: 'coordinate', args: {
    operation: 'step', run_id: runId, packet_id: packetId,
    max_bytes: nextLimit,
  } };
}

export function continueAction(runId) {
  return { action: 'coordinate', args: { operation: 'resume', run_id: runId } };
}

export function coordinateBatchAction(data, ctx) {
  const afterRunId = data?.next_batch_action?.args?.after_run_id;
  if (!afterRunId) return null;
  return {
    action: 'coordinate',
    args: { operation: 'start', after_run_id: afterRunId, max_bytes: pageBytes(ctx.input) },
  };
}

export function sameRunAction(action, runId) {
  if (!action || typeof action !== 'object' || Array.isArray(action) || typeof action.action !== 'string') return null;
  const args = action.args && typeof action.args === 'object' ? action.args : {};
  return args.run_id === runId || args.after_run_id === runId ? action : null;
}

export function coordinatedRecovery(action, runId) {
  const same = sameRunAction(action, runId);
  if (!same) return null;
  return same.action === 'begin' ? continueAction(runId) : same;
}

export function terminalContinuation(data, runId, ctx, { batch = false, actions = null } = {}) {
  const direct = coordinatedRecovery(data?.next_action, runId);
  if (direct && (!actions || actions.includes(direct.action))) return direct;
  const recovery = coordinatedRecovery(data?.recovery?.next_action, runId);
  if (recovery && (!actions || actions.includes(recovery.action))) return recovery;
  return batch && ctx ? coordinateBatchAction(data, ctx) : null;
}

export function reportReadRecoveryAction(runId, limit) {
  return { action: 'read', args: {
    run_id: runId, section: 'report', offset: 0,
    max_bytes: Math.min(COORDINATE_LIMITS.maxPacketBytes, Math.max(DAILY_HANDOFF_PAGE_BYTES, limit * 2)),
  } };
}

export function knowledgeReviewRestartAction(runId, limit) {
  return { action: 'coordinate', args: {
    operation: 'read', run_id: runId, knowledge_offset: 0, max_bytes: limit,
  } };
}

export function addReportPageAction(slot, data, maxBytes) {
  return { ...data, report_next_action: data.report_has_more
    ? runAction(slot, 'read', { section: 'report', offset: data.report_next_offset, max_bytes: maxBytes }) : null };
}

export function reportSyncProgress(slot) {
  return slot.delivery?.report_sync_pending && slot.delivery.result?.verification?.scope === 'delivery'
    ? { report_sync_pending: true, next_action: runAction(slot, 'reconcile') } : {};
}

export function knowledgeDecisionsRequired(slot, delivery) {
  return delivery.includes('knowledge')
    ? (slot.knowledge_screening ?? []).filter(candidate => candidate.eligible).map(candidate => candidate.proposal_id)
    : [];
}

export function nextKnowledgeRead(slot, proposalIds) {
  const unread = proposalIds.find(proposalId => !Object.hasOwn(slot.knowledge_seen ?? {}, proposalId));
  return unread === undefined ? null : runAction(slot, 'read', { section: 'knowledge', proposal_id: unread });
}

export function deliveryHints(source) {
  if (!source || typeof source !== 'object') return {};
  return {
    ...(source.analysis_hash ? { analysis_hash: source.analysis_hash } : {}),
    ...(Array.isArray(source.allowed_delivery) ? { allowed_delivery: source.allowed_delivery } : {}),
    ...(source.delivery_targets && typeof source.delivery_targets === 'object' ? { delivery_targets: source.delivery_targets } : {}),
    ...(source.delivery_authorization_hash ? { delivery_authorization_hash: source.delivery_authorization_hash } : {}),
    ...(Array.isArray(source.knowledge_screening) ? { knowledge_screening: source.knowledge_screening } : {}),
    ...(Array.isArray(source.knowledge_decisions_required)
      ? { knowledge_decisions_required: source.knowledge_decisions_required } : {}),
  };
}

export function wantsConfiguredDelivery(input) {
  return Array.isArray(input.approved_components) && input.approved_components.length > 0
    && typeof input.delivery_authorization_hash === 'string' && input.delivery_authorization_hash.length > 0;
}
