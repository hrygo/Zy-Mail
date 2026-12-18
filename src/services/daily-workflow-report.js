import { computeReportSignals, extractPromotedP2Risks, sortDailyActions } from '../artifacts/daily-view-model.js';
import { dailyWorkflowError } from './daily-workflow-state.js';

// The CLI limits the entire analysis input to 2 MiB. Reserve enough room for
// every code point in one serialized record and keep the cursor a safe integer.
const RECORD_OFFSET_STEP = 4 * 1024 * 1024;
const SUMMARY_PREVIEW_CHARS = 256;

export function makeDailyWorkflowReport(slot, analysis) {
  const priorities = [];
  const otherMessages = [];
  const mailIndexes = new Map();
  for (const { message_id, mail_index, level, subject, facts, interpretation, action_state, risk, evidence_gaps } of analysis.messages) {
    mailIndexes.set(message_id, mail_index);
    const target = level === 'P2' ? otherMessages : priorities;
    target.push({ mail_index, level, subject, facts, interpretation, action_state,
      ...(risk === undefined ? {} : { risk }), ...(evidence_gaps === undefined ? {} : { evidence_gaps }),
    });
  }
  priorities.sort((left, right) => left.level.localeCompare(right.level));
  return {
    run_id: slot.run_id, report_date: slot.report_date, counts: slot.counts, summary: analysis.summary,
    priorities, actions: analysis.actions.map(({ message_id, ...action }) => ({
      ...action, mail_index: mailIndexes.get(message_id),
    })), other_messages: otherMessages, connections: analysis.connections,
    ...(analysis.shard_summaries === undefined ? {} : { shard_summaries: analysis.shard_summaries }),
  };
}

/**
 * Pure presentation hints derived from report-v2.json without altering the sealed file or report_hash.
 */
export function buildPresentationHints(report = {}) {
  const priorities = Array.isArray(report?.priorities) ? report.priorities : [];
  const otherMessages = Array.isArray(report?.other_messages) ? report.other_messages : [];
  const messages = [...priorities, ...otherMessages];
  const rawActions = Array.isArray(report?.actions) ? report.actions : [];

  const levelByMailIndex = new Map();
  for (const msg of messages) {
    if (Number.isSafeInteger(msg?.mail_index) && msg?.level) {
      levelByMailIndex.set(msg.mail_index, msg.level);
    }
  }

  const signals = computeReportSignals({ messages, actions: rawActions });
  const promoted_p2_indexes = extractPromotedP2Risks(messages)
    .map((item) => item?.mail_index)
    .filter(Number.isSafeInteger);

  const indexedActions = rawActions.map((action, _hint_index) => ({
    ...action,
    _hint_index,
    level: action?.level ?? levelByMailIndex.get(action?.mail_index) ?? 'P2',
  }));
  const action_order_indexes = sortDailyActions(indexedActions).map((action) => action._hint_index);

  return {
    signals,
    promoted_p2_indexes,
    action_order_indexes,
  };
}

const recordGroups = [
  ['priorities', 'priority'], ['actions', 'action'], ['other_messages', 'other_message'],
  ['connections', 'connection'], ['shard_summaries', 'shard_summary'],
];

function reportFields(fields, nextOffset, extra = {}) {
  return { ...fields, ...extra, report_has_more: nextOffset !== null, report_next_offset: nextOffset };
}

function nextRecordOffset(index, length) {
  return index < length ? index * RECORD_OFFSET_STEP : null;
}

function ensureBudget(data, maxBytes, measure) {
  if (measure(data) > maxBytes)
    throw dailyWorkflowError('OUTPUT_BUDGET_TOO_SMALL', 'Byte budget cannot hold the daily report response');
  return data;
}

/** Each tested width must have the same continuation shape. */
function largestFittingWidth(maxWidth, fits) {
  let width = 0;
  while (width < maxWidth) {
    const trial = Math.ceil((width + maxWidth) / 2);
    if (fits(trial)) width = trial;
    else maxWidth = trial - 1;
  }
  return width;
}

function projectReportBody(report, { maxBytes, measure }, extra) {
  const full = reportFields({ report }, null, extra);
  if (measure(full) <= maxBytes) return { ok: true, result: full };

  const { run_id, report_date, counts, summary } = report;
  const preview = { run_id, report_date, counts, summary };
  for (const [field] of recordGroups) if (Object.hasOwn(report, field)) preview[field] = [];
  const length = 1 + recordGroups.reduce((count, [field]) => count + (report[field]?.length ?? 0), 0);
  const onlySummary = reportFields({ report: preview }, nextRecordOffset(1, length), extra);
  if (measure(onlySummary) > maxBytes) {
    const chars = Array.from(summary);
    preview.summary_truncated = true;
    const partial = reportFields({ report: preview }, 0, extra);
    const width = largestFittingWidth(Math.min(chars.length, SUMMARY_PREVIEW_CHARS), trial => {
      preview.summary = chars.slice(0, trial).join('');
      return measure(partial) <= maxBytes;
    });
    if (width === 0 && chars.length > 0 && extra && Object.hasOwn(extra, 'presentation_hints')) {
      return { ok: false, reason: 'hints_exhausted_summary' };
    }
    preview.summary = chars.slice(0, width).join('');
    return { ok: true, result: ensureBudget(partial, maxBytes, measure) };
  }

  let index = 1;
  for (const [field] of recordGroups) {
    for (const value of report[field] ?? []) {
      preview[field].push(value);
      const candidate = reportFields({ report: preview }, nextRecordOffset(index + 1, length), extra);
      if (measure(candidate) > maxBytes) {
        preview[field].pop();
        return {
          ok: true,
          result: ensureBudget(reportFields({ report: preview }, nextRecordOffset(index, length), extra), maxBytes, measure),
        };
      }
      index += 1;
    }
  }
  return { ok: true, result: reportFields({ report: preview }, null, extra) };
}

export function projectDailyWorkflowReport(report, { maxBytes, measure, includePresentationHints = false }) {
  if (!includePresentationHints) {
    return projectReportBody(report, { maxBytes, measure }, {}).result;
  }
  const hints = buildPresentationHints(report);
  try {
    const attempt = projectReportBody(report, { maxBytes, measure }, { presentation_hints: hints });
    if (attempt.ok) return attempt.result;
  } catch (error) {
    if (error?.code !== 'OUTPUT_BUDGET_TOO_SMALL') throw error;
  }
  return projectReportBody(report, { maxBytes, measure }, { presentation_hints_omitted: true }).result;
}

function pageReportBody(report, { offset = 0, maxBytes, measure }, extra) {
  const records = [{ kind: 'summary', value: report.summary }, ...recordGroups.flatMap(([field, kind]) =>
    (report[field] ?? []).map(value => ({ kind, value })))];
  const firstIndex = Math.floor(offset / RECORD_OFFSET_STEP);
  const start = offset % RECORD_OFFSET_STEP;
  if (!Number.isSafeInteger(offset) || offset < 0 || firstIndex >= records.length)
    throw dailyWorkflowError('INVALID_ARGUMENT', 'Invalid daily report offset');

  const report_records = [];
  const page = nextOffset => reportFields({ report_records }, nextOffset, extra);
  if (start === 0) {
    for (let index = firstIndex; index < records.length; index += 1) {
      report_records.push(records[index]);
      const candidate = page(nextRecordOffset(index + 1, records.length));
      if (measure(candidate) <= maxBytes) continue;
      report_records.pop();
      if (report_records.length) return ensureBudget(page(nextRecordOffset(index, records.length)), maxBytes, measure);
      break;
    }
    if (report_records.length) return page(null);
  }

  const record = records[firstIndex];
  const chars = Array.from(JSON.stringify(record.value));
  if (start >= chars.length || chars.length >= RECORD_OFFSET_STEP)
    throw dailyWorkflowError('INVALID_ARGUMENT', 'Invalid daily report fragment offset');

  const fragmentPage = end => {
    const complete = end === chars.length;
    const nextOffset = complete ? nextRecordOffset(firstIndex + 1, records.length) : firstIndex * RECORD_OFFSET_STEP + end;
    return reportFields({ report_records: [{ kind: record.kind, encoding: 'json', record_index: firstIndex,
      fragment: chars.slice(start, end).join(''), start_offset: start, end_offset: end, final: complete }] }, nextOffset, extra);
  };
  const finalPage = fragmentPage(chars.length);
  if (measure(finalPage) <= maxBytes) return finalPage;
  const width = largestFittingWidth(Math.min(chars.length - start - 1, maxBytes), trial =>
    measure(fragmentPage(start + trial)) <= maxBytes);
  if (width === 0) throw dailyWorkflowError('OUTPUT_BUDGET_TOO_SMALL', 'Byte budget cannot hold one daily report fragment');
  return fragmentPage(start + width);
}

export function pageDailyWorkflowReport(report, { offset = 0, maxBytes, measure, includePresentationHints = false }) {
  if (!includePresentationHints || offset !== 0) {
    return pageReportBody(report, { offset, maxBytes, measure }, {});
  }
  const hints = buildPresentationHints(report);
  try {
    return pageReportBody(report, { offset, maxBytes, measure }, { presentation_hints: hints });
  } catch (error) {
    if (error?.code !== 'OUTPUT_BUDGET_TOO_SMALL') throw error;
    return pageReportBody(report, { offset, maxBytes, measure }, { presentation_hints_omitted: true });
  }
}
