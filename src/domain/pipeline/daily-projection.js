/**
 * Daily pipeline projection rules: bounded envelope projection, report-detail
 * shedding and terminal metadata compaction used by the coordinator.
 * Pure rules only.
 */
export const REPORT_DETAIL_KEYS = Object.freeze([
  'report', 'report_records', 'report_has_more', 'report_next_offset', 'report_next_action',
  'presentation_hints', 'presentation_hints_omitted',
]);
export const PUBLIC_BLOCKED_KEYS = Object.freeze([
  'run_id', 'report_date', 'state', 'counts', 'cursor', 'reason_code', 'delivery_block',
  'remaining_inbound', 'analysis_capacity', 'after_run_id', 'recovery', 'verification',
  'delivery_verification', 'effects', 'allowed_delivery', 'delivery_targets',
  'delivery_authorization_hash', 'analysis_hash', 'knowledge_screening',
  'knowledge_decisions_required', 'last_validation_issue', 'report_sync_pending',
  ...REPORT_DETAIL_KEYS, 'next_batch_action', 'next_action',
]);

export function project(slot, extra = {}) {
  const { run_id, report_date, state, counts, cursor, reason_code, delivery_block,
    remaining_inbound, analysis_capacity, after_run_id } = slot;
  return { run_id, report_date, state, ...(counts ? { counts, cursor } : {}),
    ...(after_run_id ? { after_run_id } : {}),
    ...(remaining_inbound !== undefined ? { remaining_inbound } : {}),
    ...(analysis_capacity ? { analysis_capacity } : {}),
    ...(reason_code ? { reason_code } : {}), ...(delivery_block ? { delivery_block } : {}), next_action: null, ...extra };
}

export function stripReportDetails(data) {
  const result = { ...data };
  for (const key of REPORT_DETAIL_KEYS) delete result[key];
  return result;
}

export function pickReportDetails(data) {
  const result = {};
  for (const key of REPORT_DETAIL_KEYS) {
    if (Object.hasOwn(data, key)) result[key] = data[key];
  }
  return result;
}

export function publicBlockedPage(data) {
  const result = {};
  for (const key of PUBLIC_BLOCKED_KEYS) {
    if (Object.hasOwn(data ?? {}, key)) result[key] = data[key];
  }
  return result;
}

export function dropEmptyTerminalHints(data) {
  const result = { ...data };
  if (Array.isArray(result.knowledge_screening) && !result.knowledge_screening.length) delete result.knowledge_screening;
  return result;
}

export function compactTerminalVerification(result, key) {
  const verification = result[key];
  if (!verification || typeof verification !== 'object' || !Array.isArray(verification.checks)) return;
  const { checks, ...summary } = verification;
  result[key] = {
    ...summary,
    checks_omitted: true,
    checks_total: checks.length,
  };
}

export function compactTerminalMetadata(data) {
  const result = dropEmptyTerminalHints(data);
  compactTerminalVerification(result, 'verification');
  compactTerminalVerification(result, 'delivery_verification');
  return result;
}

export function taskSummary({ action_id, version, status, description, deadline, email_id, match_rank }) {
  const chars = Array.from(description ?? '');
  return { action_id, version, status, deadline, mail_index: email_id, match: match_rank === 0 ? 'run_or_thread' : 'keyword',
    description: chars.slice(0, 480).join(''), ...(chars.length > 480 ? { description_truncated: true } : {}) };
}
