/**
 * Daily pipeline orchestrator — status-case routing.
 *
 * The legacy `status` action and the coordinator both need the same answer to
 * "what is the next step for this persisted slot?". This module owns that
 * state ordering so the legacy facade dispatches on a pure case name instead
 * of re-deriving the predicates inline.
 */
import { canRetryPlan, wasInputRejected, wasOversized } from "../../../domain/pipeline/daily-state.js";

export const DAILY_STATUS_CASES = Object.freeze([
  'not_started', 'historical_starting', 'retry_plan', 'oversized',
  'input_rejected', 'needs_analysis', 'delivery_progress', 'blocked', 'ready',
]);

export function dailyStatusCase(slot, { historical = false } = {}) {
  if (!slot) return 'not_started';
  if (slot.state === 'starting' && historical) return 'historical_starting';
  if (canRetryPlan(slot)) return 'retry_plan';
  if (wasOversized(slot)) return 'oversized';
  if (wasInputRejected(slot)) return 'input_rejected';
  if (slot.state === 'needs_analysis' || slot.state === 'starting') return 'needs_analysis';
  if (['finishing', 'reconcile', 'finished'].includes(slot.state)) return 'delivery_progress';
  if (slot.state !== 'analysis_ready') return 'blocked';
  return 'ready';
}
