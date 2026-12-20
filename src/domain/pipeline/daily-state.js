/**
 * Daily pipeline state predicates and batch-reservation rules.
 * Pure predicates over the persisted slot shape; no I/O.
 */
import { DAILY_WORKFLOW_INPUT_LIMITS } from './daily-limits.js';
import { runAction } from './daily-actions.js';

export function wasOversized(slot, maxMails = DAILY_WORKFLOW_INPUT_LIMITS.maxMails) {
  return (slot.state === 'blocked' && slot.reason_code === 'ANALYSIS_PLAN_TOO_LARGE')
    || (slot.state === 'needs_analysis' && slot.counts?.total > maxMails);
}

export function canRetryPlan(slot, maxMails = DAILY_WORKFLOW_INPUT_LIMITS.maxMails) {
  return wasOversized(slot, maxMails) && slot.cursor?.committed === true
    && slot.counts?.total <= maxMails && !slot.analysis_capacity;
}

export function analysisStatus(slot) {
  const issue = slot.last_validation_issue ?? slot.last_rejection?.data?.validation_issues?.[0] ?? slot.validation_recovery?.validation_issue;
  return { ...(issue ? { last_validation_issue: issue } : {}), next_action: runAction(slot, 'begin') };
}

export function wasInputRejected(slot) {
  return slot?.state === 'blocked' && slot.reason_code === 'ANALYSIS_INPUT_REJECTED';
}

export function knownLegacyValidationIssue(slot) {
  const issues = slot.last_rejection?.data?.validation_issues;
  if (!Array.isArray(issues) || issues.length !== 1 || !issues[0]) return null;
  const { path, reason } = issues[0];
  return (path === '/analysis/shards' && reason === 'ORDERED_SHARDS_REQUIRED'
    || path === '/analysis/messages' && reason === 'ORDERED_COVERAGE_REQUIRED') ? { path, reason } : null;
}

export function hasReservedBatchCutoff(previous) {
  return Boolean(previous.next_batch_run_id) && Number.isSafeInteger(previous.catchup_end_index)
    && previous.catchup_end_index > previous.cursor?.end_inclusive;
}

export function matchesBatchReservation(previous, child) {
  return child.after_run_id === previous.run_id && child.catchup_end_index === previous.catchup_end_index;
}
