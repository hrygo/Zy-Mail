/**
 * Report step of the daily pipeline: report paging, blocked report status and
 * delivery progress projections. All persistence, policy and presentation
 * collaborators are injected by the legacy workflow facade.
 */
import {
  addReportPageAction, reportSyncProgress, runAction,
} from "../../../domain/pipeline/daily-actions.js";

export function createReportStep({
  failure, failOutputBudget, project, projectDailyWorkflowReport, pageDailyWorkflowReport,
  batchContinuation, storedReport, dailyDeliveryAuthorization, approvedDailyComponents,
  dailyDeliveryTargets, dailyDeliveryApprovalHash, sealedDailyDeliveryAuthorization, contentDigest,
}) {
  function reportView(slot, base, report, options) {
    const { maxBytes, measure } = options;
    const continuation = batchContinuation(slot, options);
    if (!report) return { ...base, ...continuation };
    const page = fields => ({ ...base, ...continuation, ...addReportPageAction(slot, fields, maxBytes) });
    try {
      return page(projectDailyWorkflowReport(report, {
        maxBytes,
        measure: fields => measure(page(fields)),
        includePresentationHints: true,
      }));
    } catch (error) {
      if (error.code !== 'OUTPUT_BUDGET_TOO_SMALL') throw error;
      const retry = options.reportOnly ? { action: 'finish', mode: 'report_only' } : { action: 'status' };
      failOutputBudget(slot, { ...retry, run_id: slot.run_id, max_bytes: maxBytes }, error.message, {
        state: slot.state, ...(base.reason_code ? { reason_code: base.reason_code } : {}),
        ...(base.verification ? { verification: base.verification } : {}),
      });
    }
  }

  function blockedReportStatus(slot, options, extra) {
    const report = slot.reason_code === 'DAILY_DEPLOY_VERIFICATION_FAILED' ? storedReport(slot) : null;
    const sync = reportSyncProgress(slot);
    if (!report) return project(slot, { ...extra, ...sync });
    return reportView(slot, project(slot, { ...extra, ...sync, allowed_delivery: [], effects: slot.delivery?.effects ?? {},
      ...(sync.report_sync_pending ? { delivery_verification: slot.delivery.result.verification } : {}),
      verification: { scope: 'report', ok: true } }), report, options);
  }

  function readReportPage(slot, input, options) {
    const { maxBytes, measure } = options;
    const report = storedReport(slot);
    if (!report) failure('DAILY_REPORT_NOT_READY', 'This run has no sealed local report');
    const continuation = batchContinuation(slot, options);
    const page = fields => project(slot, { ...continuation, ...addReportPageAction(slot, fields, maxBytes) });
    try {
      return page(pageDailyWorkflowReport(report, {
        offset: input.offset,
        maxBytes,
        measure: fields => measure(page(fields)),
        includePresentationHints: (input.offset ?? 0) === 0,
      }));
    } catch (error) {
      if (error.code !== 'OUTPUT_BUDGET_TOO_SMALL') throw error;
      failOutputBudget(slot, input, error.message, {
        state: slot.state, ...(slot.reason_code ? { reason_code: slot.reason_code } : {}),
        verification: { scope: 'report', ok: true },
      });
    }
  }

  function deliveryProgress(slot, options, extra = {}, report = storedReport(slot)) {
    if (slot.state === 'finished')
      return reportView(slot, project(slot, { ...slot.delivery.result, ...extra, ...reportSyncProgress(slot) }), report, options);
    const mayReadBack = Object.values(slot.delivery?.effects ?? {}).some(effect => effect.status === 'sent_unverified');
    const authorization = dailyDeliveryAuthorization();
    const authorizationMatches = slot.delivery?.authorization_hash === contentDigest(authorization);
    const canReadOriginal = authorizationMatches || sealedDailyDeliveryAuthorization(slot);
    const mayReconcile = (canReadOriginal && (mayReadBack || (slot.state === 'finishing' && slot.delivery?.staged)))
      || (authorizationMatches && !options.historical && slot.reason_code === 'DELIVERY_NOT_ATTEMPTED');
    const nextAction = slot.state === 'finishing' && !options.historical && !slot.delivery_block && authorizationMatches
      ? runAction(slot, 'finish', { mode: 'configured_delivery' })
      : mayReconcile ? runAction(slot, 'reconcile') : null;
    return reportView(slot, project(slot, { effects: slot.delivery?.effects ?? {}, ...extra,
      ...(nextAction?.action === 'finish' ? { allowed_delivery: approvedDailyComponents(authorization),
        delivery_targets: dailyDeliveryTargets(authorization),
        delivery_authorization_hash: dailyDeliveryApprovalHash(slot, slot.delivery.authorization_hash) } : {}),
      next_action: nextAction }), report, options);
  }

  return { reportView, readReportPage, blockedReportStatus, deliveryProgress };
}
