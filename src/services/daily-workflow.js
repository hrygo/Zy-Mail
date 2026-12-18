import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { atomicWriteJson, buildMarkdownArtifact } from '../artifacts/builders.js';
import { contentDigest } from '../cli/agent-result.js';
import { assertContract, validateAnalysisAgainstBriefing } from '../contracts/index.js';
import { DAILY_WORKFLOW_INPUT_LIMITS } from '../contracts/input-fields.js';
import { openReadOnlyDb } from '../db/read-only.js';
import { closeDb, getDb, initSchema } from '../db/index.js';
import { createLocalCliPrincipal } from '../knowledge/policy.js';
import { createRuntimeSigner, loadCurrentRunContext } from '../knowledge/runtime.js';
import { paths } from '../paths.js';
import { cstDateFromTimestamp, cstDateStr, previousDate } from '../util.js';
import { config } from '../config.js';
import { htmlToText } from '../constants.js';
import { isValidDailyReportDate, loadVerifiedDailyAnalysisInput, projectCompactDailyEmail } from './daily-analysis-read.js';
import { dailyWorkflowRequiredBodyReads, requiredDailyShardSummaryCount } from './daily-analysis-shards.js';
import { dailyContextTaskCandidates } from './daily-context-candidates.js';
import { assembleDailyAnalysis, submitDailyAnalysisWithLocalParse, verifySubmittedEvidence } from './daily-analysis-submission.js';
import { readDailyEvidence, readDailyEvidenceWithLocalParse } from './daily-evidence-read.js';
import { attachmentPageWindow } from './agent-attachment-read.js';
import {
  appendEvidenceReceipt, assertDailyAttachmentReadHash, DAILY_WORKFLOW_MAX_RECEIPTS, discardDailyAttachmentEvidence,
  listDailyEvidenceReceipts, openEvidenceSession,
} from './daily-evidence-session.js';
import { prepareDailyAgentInputs } from './daily-mechanical.js';
import { dailyRunFingerprint, evidenceHash } from './daily-source-context.js';
import {
  assertDailyWorkflowCorrelationAvailable, dailyWorkflowError, dailyWorkflowRunPaths, legacyDailyDateFromRun,
  readDailyWorkflowSlot, readOptionalDailyJson, priorDailyWorkflowSlots, bindDailyWorkflowCorrelation,
  reserveDailyWorkflowBatch, reserveDailyWorkflowSlot, saveDailyWorkflowSlot, withDailyWorkflowGate, workflowDateFromRun,
} from './daily-workflow-state.js';
import { buildDailyBriefing, loadLocalInboundEmails, loadLocalReplySignals } from './local-briefing.js';
import { withCommitStatus } from './pipeline-briefing-recovery.js';
import {
  beginPipelineRun, commitPipelineRun, failPipelineRun, readPipelineCursor, readPipelineRun, readStagingPipelineRun,
} from './pipeline-cursor.js';
import { dailyRunCounts, recordPipelineEvent } from './pipeline-telemetry.js';
import { finishConfiguredDaily, repairFinalDailyReportIndex } from './daily-workflow-delivery.js';
import {
  approvedDailyComponents, dailyDeliveryApprovalHash, dailyDeliveryAuthorization, dailyDeliveryTargets,
  hasDailyDeliveryOperations, sealedDailyDeliveryAuthorization,
} from './daily-workflow-effects.js';
import { applyDailyKnowledge, readDailyKnowledgeCandidate } from './daily-workflow-knowledge.js';
import { makeDailyWorkflowReport, pageDailyWorkflowReport, projectDailyWorkflowReport } from './daily-workflow-report.js';
import { deriveDeliveryStatusFromEffects, resolveIndexedDailyWorkflowMarkdown, upsertDailyReport } from './daily-report-store.js';

const PAGE_BYTES = 16_384;
const { windowMails: WINDOW_MAILS, maxMails: MAX_MAILS,
  maxReadChars: MAX_BODY_PAGE_CHARS, maxResponseBytes: MAX_PAGE_BYTES } = DAILY_WORKFLOW_INPUT_LIMITS;
const BODY_CHARS = 2500;
const INLINE_TASKS = 5;
const BACKLOG_LIMIT = 5;
const SEALED_STATES = new Set(['analysis_ready', 'finishing', 'reconcile', 'finished']);

function next(action, args) {
  return { action, args };
}

function project(slot, extra = {}) {
  const { run_id, report_date, state, counts, cursor, reason_code, delivery_block,
    remaining_inbound, analysis_capacity, after_run_id } = slot;
  return { run_id, report_date, state, ...(counts ? { counts, cursor } : {}),
    ...(after_run_id ? { after_run_id } : {}),
    ...(remaining_inbound !== undefined ? { remaining_inbound } : {}),
    ...(analysis_capacity ? { analysis_capacity } : {}),
    ...(reason_code ? { reason_code } : {}), ...(delivery_block ? { delivery_block } : {}), next_action: null, ...extra };
}

function failure(code, message, details) {
  throw dailyWorkflowError(code, message, details);
}

function runAction(slot, action, args = {}) {
  return next(action, { run_id: slot.run_id, ...args });
}

function isCommitted(db, slot) {
  const run = readPipelineRun(db, slot?.run_id);
  return run?.pipeline === 'daily' && ['ready', 'completed'].includes(run.status);
}

function wasOversized(slot) {
  return (slot.state === 'blocked' && slot.reason_code === 'ANALYSIS_PLAN_TOO_LARGE')
    || (slot.state === 'needs_analysis' && slot.counts?.total > MAX_MAILS);
}

function canRetryPlan(slot) {
  return wasOversized(slot) && slot.cursor?.committed === true
    && slot.counts?.total <= MAX_MAILS && !slot.analysis_capacity;
}

function analysisStatus(slot) {
  const issue = slot.last_validation_issue ?? slot.last_rejection?.data?.validation_issues?.[0] ?? slot.validation_recovery?.validation_issue;
  return { ...(issue ? { last_validation_issue: issue } : {}), next_action: runAction(slot, 'begin') };
}

function wasInputRejected(slot) {
  return slot?.state === 'blocked' && slot.reason_code === 'ANALYSIS_INPUT_REJECTED';
}

function knownLegacyValidationIssue(slot) {
  const issues = slot.last_rejection?.data?.validation_issues;
  if (!Array.isArray(issues) || issues.length !== 1 || !issues[0]) return null;
  const { path, reason } = issues[0];
  return (path === '/analysis/shards' && reason === 'ORDERED_SHARDS_REQUIRED'
    || path === '/analysis/messages' && reason === 'ORDERED_COVERAGE_REQUIRED') ? { path, reason } : null;
}

function rejectedRecoveryBlock(db, slot, runtime) {
  const { data, hash } = slot.last_rejection ?? {};
  if (!knownLegacyValidationIssue(slot) || data.failure_stage !== 'validate' || data.business_write_started !== false
    || !/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(slot.validation_attempts) || slot.validation_attempts < 2)
    return 'VALIDATION_RECOVERY_PROOF_UNAVAILABLE';
  const markers = ['pending', 'request_hash', 'analysis_hash', 'report_hash', 'report_version',
    'delivery', 'delivery_block', 'knowledge_screening', 'capture_contexts', 'knowledge_seen'];
  if (markers.some(field => Object.hasOwn(slot, field))) return 'VALIDATION_RECOVERY_WRITE_MARKER';
  if (!db) return 'VALIDATION_RECOVERY_STATE_UNAVAILABLE';
  try {
    const run = readPipelineRun(db, slot.run_id);
    if (run?.pipeline !== 'daily' || run.status !== 'ready' || slot.cursor?.committed !== true
      || run.startIndex !== slot.cursor.start_exclusive || run.endIndex !== slot.cursor.end_inclusive
      || run.inputCount !== slot.counts?.total || readPipelineCursor(db, 'daily').committed_index < run.endIndex)
      return 'VALIDATION_RECOVERY_WINDOW_NOT_READY';
    const writtenFiles = ['agentAnalysis', 'analysisEvidence', 'report', 'reportV2', 'artifactManifest',
      'obsidianOut', 'feishuCard', 'actionItems', 'deployState'];
    if (writtenFiles.some(field => lstatSync(runtime[field], { throwIfNoEntry: false })))
      return 'VALIDATION_RECOVERY_ARTIFACT_EXISTS';
    if (hasDailyDeliveryOperations(db, slot.run_id)) return 'VALIDATION_RECOVERY_DELIVERY_EXISTS';
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='daily_reports'").get()
      && db.prepare('SELECT 1 FROM daily_reports WHERE run_id=?').get(slot.run_id))
      return 'VALIDATION_RECOVERY_ARTIFACT_EXISTS';
    if (db.prepare(`SELECT 1 FROM pipeline_run_events WHERE run_id=?
      AND event_name IN ('analysis_completed','artifacts_built','deploy_started','deploy_completed','deploy_failed',
        'verification_completed','verification_failed') LIMIT 1`).get(slot.run_id))
      return 'VALIDATION_RECOVERY_WRITE_MARKER';
  } catch {
    return 'VALIDATION_RECOVERY_STATE_UNAVAILABLE';
  }
  return null;
}

function rejectedAnalysisStatus(db, slot) {
  const { path, reason: issueReason } = slot.last_rejection?.data?.validation_issues?.[0] ?? {};
  const issue = typeof path === 'string' && path.length <= 256 && /^\/analysis(?:\/[a-zA-Z0-9_-]+)*$/.test(path)
    && typeof issueReason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(issueReason)
    ? { path, reason: issueReason } : null;
  const reason = rejectedRecoveryBlock(db, slot, dailyWorkflowRunPaths(slot.run_id));
  return {
    ...(issue ? { last_validation_issue: issue } : {}),
    recovery: reason ? { reason_code: reason, next_action: null } : { next_action: runAction(slot, 'begin') },
  };
}

function readRejectedAnalysisStatus(slot) {
  let db;
  try { db = openReadOnlyDb(paths.db); }
  catch { return rejectedAnalysisStatus(null, slot); }
  try { return rejectedAnalysisStatus(db, slot); }
  finally { db.close(); }
}

function recoverRejectedAnalysis(db, slot, runtime, account) {
  const reason = rejectedRecoveryBlock(db, slot, runtime);
  if (reason) failure('DAILY_VALIDATION_RECOVERY_BLOCKED', 'The rejected run could not be proven safe to reopen',
    { run_id: slot.run_id, reason_code: reason, next_action: null });
  const resumed = { ...slot, state: 'needs_analysis',
    validation_recovery: { reason_code: slot.reason_code, validation_attempts: slot.validation_attempts,
      validation_issue: knownLegacyValidationIssue(slot) } };
  const { briefing } = verifiedBundle(db, resumed, runtime, account);
  if (briefing.meta?.date !== slot.report_date)
    failure('DAILY_SNAPSHOT_MISMATCH', 'The daily snapshot belongs to a different report date',
      { reason_code: 'SNAPSHOT_MISMATCH', snapshot_component: 'report_date' });
  delete resumed.reason_code;
  delete resumed.validation_attempts;
  delete resumed.last_rejection;
  saveDailyWorkflowSlot(resumed);
  return resumed;
}

function retainedCapacity(slot) {
  return slot.analysis_capacity ?? {
    max_mails: MAX_MAILS, max_evidence_receipts: DAILY_WORKFLOW_MAX_RECEIPTS,
    snapshot_retained: Boolean(slot.cursor?.committed),
  };
}

function capacityBlockedReceipt(slot, extra = {}) {
  return project(slot, { ...extra, state: 'blocked', reason_code: 'ANALYSIS_PLAN_TOO_LARGE',
    analysis_capacity: retainedCapacity(slot) });
}

function pendingReports(db, before, account) {
  const reports = [];
  for (const slot of priorDailyWorkflowSlots(before, { account })) {
    const oversized = wasOversized(slot) && db && isCommitted(db, slot);
    const needsAnalysis = oversized ? canRetryPlan(slot)
      : slot.state === 'needs_analysis' || (slot.state === 'starting' && db && isCommitted(db, slot));
    if (needsAnalysis) reports.push(project(slot, analysisStatus(slot)));
    else if (oversized) reports.push(capacityBlockedReceipt(slot));
    else if (wasInputRejected(slot)) reports.push(project(slot, rejectedAnalysisStatus(db, slot)));
    else if (slot.state === 'analysis_ready' && !slot.report_hash)
      reports.push(project(slot, { next_action: runAction(slot, 'finish', { mode: 'report_only' }) }));
    if (reports.length > BACKLOG_LIMIT) break;
  }
  if (!reports.length) return {};
  const more = reports.length > BACKLOG_LIMIT;
  return { unfinished_reports: reports.slice(0, BACKLOG_LIMIT), unfinished_reports_has_more: more,
    unfinished_reports_next_action: more
      ? next('status', { unfinished_reports_before: reports[BACKLOG_LIMIT - 1].report_date }) : null };
}

function workflowBacklog(before, account) {
  const db = existsSync(paths.db) ? openReadOnlyDb(paths.db) : null;
  try { return pendingReports(db, before, account); }
  finally { db?.close(); }
}

function sameWindow(briefing, slot, run) {
  return briefing?.run_id === slot.run_id && briefing.pipeline === 'daily' && briefing.meta?.date === slot.report_date
    && briefing.cursor?.start_exclusive === run.startIndex && briefing.cursor?.end_inclusive === run.endIndex
    && briefing.emails?.length === run.inputCount;
}

export function assertNoPendingDailyReservation(db, date, account) {
  const last_run_id = readPipelineCursor(db, 'daily', { required: false })?.last_run_id;
  const previousDate = workflowDateFromRun(last_run_id);
  const reservation = previousDate && previousDate < date && activeBatchReservation(db, previousDate, last_run_id, account);
  if (reservation) failure('DAILY_RESERVED_BATCH_PENDING', 'An earlier reserved daily batch still owns the next part of the cursor',
    { run_id: reservation.next_batch_run_id, report_date: reservation.report_date,
      next_action: next('begin', { after_run_id: reservation.run_id }) });
}

function checkNewDailyWindow(db, date, account) {
  assertNoPendingDailyReservation(db, date, account);
  const existingWindow = (runId, status) => failure('DAILY_EXISTING_RUN',
    'A daily window already exists. Inspect the original run before any new work.',
    { run_id: runId, report_date: date, reason_code: 'EXISTING_WINDOW',
      recovery: !workflowDateFromRun(runId) && ['ready', 'completed'].includes(status)
        ? { command: 'pipeline analysis-read', input: { run_id: runId, report_date: date, section: 'handoff' } }
        : { command: 'pipeline timeline', args: ['--run-id', runId] } });
  const { last_run_id: previous } = readPipelineCursor(db, 'daily');
  const prior = previous && readPipelineRun(db, previous);
  if (prior) {
    let priorDay = workflowDateFromRun(prior.runId) ?? legacyDailyDateFromRun(prior.runId);
    if (!priorDay) {
      try {
        const legacy = readOptionalDailyJson(paths.agentBrief);
        if (legacy?.run_id === prior.runId) priorDay = legacy.meta?.date;
      } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      priorDay ||= cstDateFromTimestamp(prior.createdAt);
    }
    if (priorDay === date) existingWindow(prior.runId, prior.status);
  }
  const legacy = db.prepare(`SELECT run_id, status FROM pipeline_runs
    WHERE pipeline = 'daily' AND status IN ('ready', 'completed')
      AND (run_id GLOB ? OR (run_id NOT GLOB 'daily-wf-*' AND run_id NOT GLOB 'daily-legacy-*'
        AND date(created_at, '+8 hours') = ?))
    ORDER BY created_at DESC LIMIT 1
  `).get(`daily-legacy-${date}-*`, date);
  if (legacy) existingWindow(legacy.run_id, legacy.status);
  const staging = readStagingPipelineRun(db, 'daily');
  const stagingDay = workflowDateFromRun(staging?.runId);
  if (stagingDay && stagingDay < date) {
    const interrupted = readDailyWorkflowSlot(stagingDay, { runId: staging.runId });
    if (interrupted && ['starting', 'blocked'].includes(interrupted.state)) {
      failPipelineRun(db, staging.runId, 'Daily window expired before its cursor was committed');
      if (interrupted.state === 'starting') {
        Object.assign(interrupted, { state: 'blocked', reason_code: 'UNCOMMITTED_WINDOW_EXPIRED' });
        saveDailyWorkflowSlot(interrupted);
      }
      return;
    }
  }
  if (staging) existingWindow(staging.runId, 'staging');
}

function latestMailIndex(db) {
  const { committed_index } = readPipelineCursor(db, 'daily');
  return Math.max(committed_index, db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM emails').get().id);
}

function ownsBatchCursor(db, previous) {
  const { committed_index, last_run_id } = readPipelineCursor(db, 'daily');
  const staged = readStagingPipelineRun(db, 'daily');
  return previous.cursor?.committed === true && committed_index === previous.cursor.end_inclusive
    && last_run_id === previous.run_id && (!staged || staged.runId === previous.next_batch_run_id);
}

function requireBatchCursor(db, previous) {
  if (!ownsBatchCursor(db, previous))
    failure('DAILY_BATCH_CURSOR_MOVED', 'Another daily run owns the next part of the cursor', {
      next_action: next('begin', {}),
    });
}

function hasReservedBatchCutoff(previous) {
  return Boolean(previous.next_batch_run_id) && Number.isSafeInteger(previous.catchup_end_index)
    && previous.catchup_end_index > previous.cursor?.end_inclusive;
}

function matchesBatchReservation(previous, child) {
  return child.after_run_id === previous.run_id && child.catchup_end_index === previous.catchup_end_index;
}

function mayStartReservedBatch(db, previous, child) {
  if (child && child.state !== 'starting') return false;
  const run = readPipelineRun(db, previous.next_batch_run_id);
  return (!run || (run.pipeline === 'daily' && run.status === 'staging'
    && run.startIndex === previous.cursor.end_inclusive && run.endIndex <= previous.catchup_end_index))
    && ownsBatchCursor(db, previous);
}

function activeBatchReservation(db, date, runId, account) {
  try {
    const previous = readDailyWorkflowSlot(date, { account, runId });
    if (!previous || !hasReservedBatchCutoff(previous) || !(previous.remaining_inbound > 0)
      || !isCommitted(db, previous) || !storedReport(previous)) return null;
    const child = readDailyWorkflowSlot(date, { account, runId: previous.next_batch_run_id });
    return (!child || matchesBatchReservation(previous, child)) && mayStartReservedBatch(db, previous, child) ? previous : null;
  } catch (error) {
    if (error instanceof SyntaxError || ['DAILY_WORKFLOW_ACCOUNT_CHANGED',
      'DAILY_WORKFLOW_STATE_INVALID', 'DAILY_REPORT_MISMATCH'].includes(error.code)) return null;
    throw error;
  }
}

function batchContinuation(slot, { historical, account }) {
  if (!slot.report_hash || !(slot.remaining_inbound > 0)) return {};
  const continuation = { next_batch_action: next('begin', { after_run_id: slot.run_id }) };
  if (!historical) return continuation;
  if (!hasReservedBatchCutoff(slot)) return {};
  let db;
  try {
    db = openReadOnlyDb(paths.db);
    if (!isCommitted(db, slot)) return {};
    const child = readDailyWorkflowSlot(slot.report_date, { account, runId: slot.next_batch_run_id });
    if (child && !matchesBatchReservation(slot, child)) return {};
    if (child && isCommitted(db, child)) return continuation;
    if (mayStartReservedBatch(db, slot, child)) return continuation;
  } catch {
    // Unverifiable reservations have no continuation. Explicit begin diagnoses the stored state.
  } finally { db?.close(); }
  return {};
}

function beginBacklogBatch(db, previous, account, historical, { correlationId = null } = {}) {
  const { run_id: afterRunId, report_date: date } = previous;
  if (historical && !previous.next_batch_run_id)
    failure('DAILY_RUN_EXPIRED', 'This date has no reserved follow-up batch. Start the current daily report.',
      { run_id: afterRunId, reason_code: 'HISTORICAL_BATCH_UNRESERVED', next_action: next('begin', {}) });
  if (!(previous.remaining_inbound > 0) || !previous.cursor?.committed
    || !isCommitted(db, previous) || !storedReport(previous))
    failure('DAILY_BATCH_NOT_READY', 'The preceding run must have a verified report and remaining mail', {
      run_id: afterRunId,
    });
  if (previous.next_batch_run_id) {
    if (historical && !hasReservedBatchCutoff(previous))
      failure('DAILY_WORKFLOW_STATE_INVALID', 'The historical batch reservation has no verified cursor cutoff');
    const saved = readDailyWorkflowSlot(date, { account, runId: previous.next_batch_run_id });
    if (saved) {
      if (!matchesBatchReservation(previous, saved))
        failure('DAILY_WORKFLOW_STATE_INVALID', 'The daily batch does not match its preceding run');
      return saved;
    }
  }
  requireBatchCursor(db, previous);
  return reserveDailyWorkflowBatch(previous, account, previous.catchup_end_index ?? latestMailIndex(db),
    paths, { correlationId });
}

async function prepareRun(db, slot, runtime, account, now) {
  let run = readPipelineRun(db, slot.run_id);
  if (slot.after_run_id && (!run || run.status === 'staging')) {
    const previous = readDailyWorkflowSlot(slot.report_date, { account, runId: slot.after_run_id });
    if (previous?.next_batch_run_id !== slot.run_id || !matchesBatchReservation(previous, slot)
      || !hasReservedBatchCutoff(previous))
      failure('DAILY_WORKFLOW_STATE_INVALID', 'The daily batch does not match its preceding run');
    requireBatchCursor(db, previous);
  }
  if (!run) {
    if (slot.catchup_end_index === undefined) {
      slot.catchup_end_index = latestMailIndex(db);
      saveDailyWorkflowSlot(slot);
    }
    run = beginPipelineRun(db, 'daily', { runId: slot.run_id, now: now.toISOString(),
      maxInputCount: WINDOW_MAILS, maxEndIndex: slot.catchup_end_index });
  }
  recordPipelineEvent(db, { runId: run.runId, eventName: 'daily_started' });
  mkdirSync(runtime.folder, { recursive: true, mode: 0o700 });
  let briefing;
  try { briefing = readOptionalDailyJson(runtime.agentBrief); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    failure('DAILY_SNAPSHOT_MISMATCH', 'The reserved daily briefing is malformed', { reason_code: 'SNAPSHOT_MISMATCH' });
  }
  if (!briefing && run.status === 'staging') {
    briefing = buildDailyBriefing({
      emails: loadLocalInboundEmails(db, run), date: slot.report_date, run, generatedAt: run.createdAt ?? now.toISOString(),
      sentEmails: loadLocalReplySignals(db, { endIndex: run.endIndex, sinceDate: previousDate(slot.report_date) }),
    });
  }
  if (!sameWindow(briefing, slot, run) || !['staging', 'ready'].includes(run.status))
    failure('DAILY_SNAPSHOT_MISMATCH', 'The reserved daily snapshot could not be recovered', { reason_code: 'SNAPSHOT_MISMATCH' });
  briefing = withCommitStatus(briefing, true);
  assertContract('briefing-v2', briefing);
  if (run.status === 'staging') atomicWriteJson(runtime.agentBrief, withCommitStatus(briefing, false));
  const { pack } = await prepareDailyAgentInputs({ db, briefing, accountNamespace: account, runtime, localOnly: true });
  Object.assign(slot, { counts: pack.counts, cursor: withCommitStatus(briefing, run.status === 'ready').cursor,
    fingerprint: dailyRunFingerprint(briefing) });
  if (exceedsAnalysisCapacity(pack, pack.analysis_plan)) {
    blockOversizedPlan(db, slot, run);
    return;
  }
  slot.remaining_inbound ??= db.prepare("SELECT COUNT(*) AS count FROM emails WHERE id > ? AND id <= ? AND direction='inbound'")
    .get(run.endIndex, slot.catchup_end_index ?? latestMailIndex(db)).count;
  const counts = dailyRunCounts({ briefing, pack });
  recordPipelineEvent(db, { runId: run.runId, eventName: 'briefing_ready', ...counts });
  if (run.status === 'staging') commitPipelineRun(db, run, { briefingPath: runtime.agentBrief, now: now.toISOString() });
  atomicWriteJson(runtime.agentBrief, briefing);
  slot.cursor = briefing.cursor;
  slot.state = pack.counts.total === 0 ? 'empty' : 'needs_analysis';
  if (slot.state === 'needs_analysis') recordPipelineEvent(db, { runId: run.runId, eventName: 'analysis_started', ...counts });
  saveDailyWorkflowSlot(slot);
}

function exceedsAnalysisCapacity(pack, plan) {
  return pack.counts.total > MAX_MAILS || plan.state === 'too_large'
    || dailyWorkflowRequiredBodyReads(plan, MAX_BODY_PAGE_CHARS) > DAILY_WORKFLOW_MAX_RECEIPTS;
}

function blockOversizedPlan(db, slot, run) {
  Object.assign(slot, { state: 'blocked', reason_code: 'ANALYSIS_PLAN_TOO_LARGE', analysis_capacity: retainedCapacity(slot) });
  if (run.status === 'staging') failPipelineRun(db, run.runId, 'Daily analysis capacity was exceeded before cursor commit');
  saveDailyWorkflowSlot(slot);
}

function recoverOversizedPlan(db, slot, runtime, account) {
  const bundle = verifiedBundle(db, slot, runtime, account, { allowLegacyOversizedPlan: true });
  if (exceedsAnalysisCapacity(bundle.pack, bundle.plan)) {
    blockOversizedPlan(db, slot, readPipelineRun(db, slot.run_id));
    return;
  }
  if (bundle.pack.analysis_plan.state === 'too_large')
    atomicWriteJson(runtime.analysisInput, { ...bundle.pack, analysis_plan: bundle.plan });
  // If interrupted after the atomic plan replacement, the newer plan still
  // validates against the original briefing and the retry completes the slot.
  recordPipelineEvent(db, { runId: slot.run_id, eventName: 'analysis_started', ...dailyRunCounts(bundle) });
  slot.state = 'needs_analysis';
  delete slot.reason_code;
  saveDailyWorkflowSlot(slot);
}

function verifiedBundle(db, slot, runtime, account, { allowLegacyOversizedPlan = false } = {}) {
  const input = { run_id: slot.run_id, report_date: slot.report_date };
  let component = 'signing_key';
  try {
    const signer = createRuntimeSigner();
    const principal = createLocalCliPrincipal();
    component = 'committed_briefing';
    const runContext = loadCurrentRunContext(db, slot.run_id, account, runtime);
    component = 'run_binding';
    if (slot.fingerprint !== dailyRunFingerprint(runContext.briefing))
      throw new Error('Daily run fingerprint changed');
    component = 'analysis_inputs';
    const bundle = loadVerifiedDailyAnalysisInput({ db, input, runtimePaths: runtime, runContext, signer, principal,
      requireLiveEvidence: allowLegacyOversizedPlan || slot.state === 'needs_analysis' && !slot.pending,
      allowLegacyOversizedPlan });
    return { ...bundle, db, runtime, runContext, principal, signer };
  } catch {
    failure('DAILY_SNAPSHOT_MISMATCH', 'The daily snapshot or its context could not be verified',
      { reason_code: 'SNAPSHOT_MISMATCH', snapshot_component: component });
  }
}

function taskSummary({ action_id, version, status, description, deadline, email_id, match_rank }) {
  const chars = Array.from(description ?? '');
  return { action_id, version, status, deadline, mail_index: email_id, match: match_rank === 0 ? 'run_or_thread' : 'keyword',
    description: chars.slice(0, 480).join(''), ...(chars.length > 480 ? { description_truncated: true } : {}) };
}

function failOutputBudget(slot, input, message, details = {}) {
  const { action, ...args } = input;
  const maxBytes = input.max_bytes ?? PAGE_BYTES;
  const retryWithRunId = action === 'begin' && !input.run_id;
  const nextAction = maxBytes < MAX_PAGE_BYTES || retryWithRunId
    ? runAction(slot, action, { ...args, max_bytes: Math.min(MAX_PAGE_BYTES, Math.max(PAGE_BYTES, maxBytes * 2)) }) : null;
  failure('OUTPUT_BUDGET_TOO_SMALL', message, { ...details, run_id: slot.run_id, next_action: nextAction,
    max_bytes_limit: MAX_PAGE_BYTES });
}

function pageList(items, start, build, maxBytes, measure, tooSmall) {
  if (start >= items.length) failure('INVALID_ARGUMENT', 'page_start is outside this result');
  const records = [];
  let end = start;
  while (end < items.length) {
    records.push(items[end]);
    const page = build(records, end + 1 < items.length ? end + 1 : null);
    if (measure(page) > maxBytes) {
      records.pop();
      break;
    }
    end += 1;
  }
  if (end === start) tooSmall();
  return build(records, end < items.length ? end : null);
}

function pageTasks(slot, bundle, input, measure) {
  const { page_start, max_bytes = PAGE_BYTES } = input;
  const candidates = dailyContextTaskCandidates(bundle.context).map(taskSummary);
  return pageList(candidates, page_start, (existing_tasks, nextStart) => project(slot, {
    page_start, existing_tasks, total: candidates.length, next_start: nextStart,
    next_action: nextStart === null ? null : runAction(slot, 'read', { section: 'tasks', page_start: nextStart, max_bytes }),
  }), max_bytes, measure, () => failOutputBudget(slot, input, 'Byte budget cannot hold one task'));
}

function pageAttachments(slot, bundle, input, measure) {
  const { mail_index, page_start, max_bytes = PAGE_BYTES } = input;
  const email = bundle.pack.emails.find(record => record.mail_index === mail_index);
  if (!email) failure('SOURCE_NOT_AVAILABLE', 'Evidence reference does not belong to this run');
  const { attachments } = projectCompactDailyEmail(email, bundle.runContext.accountNamespace);
  return pageList(attachments, page_start, (records, nextStart) => project(slot, {
    mail_index, page_start, attachments: records, total: attachments.length, next_start: nextStart,
    next_action: nextStart === null ? null : runAction(slot, 'read', { section: 'attachments', mail_index, page_start: nextStart, max_bytes }),
  }), max_bytes, measure, () => failOutputBudget(slot, input, 'Byte budget cannot hold one attachment'));
}

function pageHandoff(slot, bundle, input, measure, backlog = {}) {
  const { page_start = 0, max_bytes = PAGE_BYTES } = input;
  const { pack, plan, runContext } = bundle;
  if (page_start >= pack.emails.length)
    failure('INVALID_ARGUMENT', 'page_start is outside the daily snapshot');
  const mails = [];
  const sourceBody = bundle.db.prepare('SELECT text_body,html_body FROM emails WHERE id=? AND message_id=?');
  const candidates = page_start === 0 ? dailyContextTaskCandidates(bundle.context) : [];
  const tasks = candidates.slice(0, INLINE_TASKS).map(taskSummary);
  const requiredSummaries = requiredDailyShardSummaryCount(plan);
  const analysisPlan = { state: plan.state, required_shards: plan.required_shards,
    required_shard_summaries: requiredSummaries,
    ...(requiredSummaries ? { max_shard_summary_chars: plan.reduce_max_chars } : {}),
    required_body_reads: dailyWorkflowRequiredBodyReads(plan, MAX_BODY_PAGE_CHARS),
    max_evidence_receipts: DAILY_WORKFLOW_MAX_RECEIPTS };
  const analysisTemplate = { summary: '', messages: [], connections: [], actions: [], knowledge_proposals: [],
    ...(requiredSummaries ? { shards: Array.from({ length: requiredSummaries }, (_, shard_index) => ({ shard_index, summary: '' })) } : {}) };
  const page = (nextStart) => project(slot, {
    ...backlog,
    page_start, next_start: nextStart, max_bytes, mails, analysis_plan: analysisPlan,
    ...(nextStart === null ? { analysis_template: analysisTemplate } : {}),
    ...(tasks.length ? { existing_tasks: tasks } : {}),
    ...(candidates.length ? { task_context: { total: candidates.length, coverage: bundle.context.coverage.tasks,
      next_action: tasks.length < candidates.length
        ? runAction(slot, 'read', { section: 'tasks', page_start: tasks.length, max_bytes }) : null } } : {}),
    next_action: nextStart === null ? next('submit', { run_id: slot.run_id })
      : next('read', { run_id: slot.run_id, section: 'handoff', page_start: nextStart, max_bytes }),
  });
  for (let index = page_start; index < pack.emails.length; index += 1) {
    const email = pack.emails[index];
    const mail = projectCompactDailyEmail(email, runContext.accountNamespace);
    const source = sourceBody.get(email.mail_index, email.message_id);
    if (!source) failure('DAILY_SNAPSHOT_MISMATCH', 'A mail in the snapshot has no local source', { reason_code: 'SNAPSHOT_MISMATCH' });
    const bodyText = String(source.text_body || htmlToText(source.html_body || ''));
    if (!bodyText.startsWith(mail.text)) failure('DAILY_SNAPSHOT_MISMATCH', 'A mail body no longer matches its snapshot', { reason_code: 'SNAPSHOT_MISMATCH' });
    mail.total_chars = Array.from(bodyText).length;
    mail.next_offset = mail.preview_end < mail.total_chars ? mail.preview_end : null;
    mail.evidence_ref = `mail:${email.mail_index}`;
    if (plan.state === 'sharded') mail.shards = plan.shards.flatMap((shard, shard_index) => shard.parts
      .filter(part => part.mail_index === email.mail_index)
      .map(({ start, end }) => ({ shard_index, start, end })));
    mails.push(mail);
    const end = index + 1;
    const nextStart = end < pack.emails.length ? end : null;
    if (mails.length === 1 && measure(page(nextStart)) > max_bytes) {
      tasks.length = 0;
      if (mail.attachments.length && measure(page(nextStart)) > max_bytes) {
        mail.attachment_count = mail.attachments.length;
        mail.attachments = [];
        mail.attachments_next_action = runAction(slot, 'read', { section: 'attachments', mail_index: mail.mail_index, page_start: 0, max_bytes });
      }
    }
    if (measure(page(nextStart)) > max_bytes) {
      mails.pop();
      break;
    }
  }
  if (!mails.length) failOutputBudget(slot, input, 'Byte budget cannot hold one handoff record');
  let changed = false;
  for (const mail of mails) {
    const previous = slot.previews[mail.mail_index];
    if (previous !== mail.preview_end) {
      slot.previews[mail.mail_index] = mail.preview_end;
      changed = true;
    }
  }
  if (changed) saveDailyWorkflowSlot(slot);
  const end = page_start + mails.length;
  return page(end < pack.emails.length ? end : null);
}

function evidenceResponse(slot, input, result, ref, observation) {
  const { read_receipt: _receipt, source_observation: _observation, local_path: _path, ...data } = result;
  if (data.availability === 'ready' && data.start_offset === undefined) {
    data.start_offset = Math.min(data.offset, data.total_chars);
    data.end_offset = data.start_offset + Array.from(data.text ?? '').length;
  }
  return project(slot, { ...data, evidence_ref: ref, ...(observation ? { source_scope: observation.scope } : {}),
    next_action: data.next_offset == null ? null : next('read', { ...targetForNextRead(input), offset: data.next_offset }) });
}

function fitReadResult(slot, input, result, ref, observation, measure, pageSpans) {
  const maxBytes = input.max_bytes ?? PAGE_BYTES;
  const fits = data => measure(evidenceResponse(slot, input, data, ref, observation)) <= maxBytes;
  if (fits(result)) return result;
  const chars = Array.from(result.text ?? '');
  const start = Math.min(result.offset, result.total_chars);
  const shortened = length => ({ ...result, ...attachmentPageWindow(pageSpans, start, start + length),
    text: chars.slice(0, length).join(''), start_offset: start,
    end_offset: start + length, next_offset: start + length, truncated: true });
  let length = 0;
  let upper = chars.length - 1;
  while (length < upper) {
    const width = Math.ceil((length + upper) / 2);
    if (fits(shortened(width))) length = width;
    else upper = width - 1;
  }
  if (!length) failOutputBudget(slot, input, 'Byte budget cannot hold an evidence page');
  return shortened(length);
}

async function readSource(slot, bundle, input, measure) {
  const email = bundle.briefing.emails.find(item => item.mail_index === input.mail_index);
  if (!email || (input.section === 'attachment' && !email.attachments?.some(item => item.attachment_id === input.attachment_id)))
    failure('SOURCE_NOT_AVAILABLE', 'Evidence reference does not belong to this run', { reason_code: 'EVIDENCE_REF_UNKNOWN' });
  const target = { run_id: slot.run_id, max_chars: input.max_chars ?? BODY_CHARS,
    ...(input.section === 'body' ? { message_id: email.message_id, offset: input.offset ?? slot.previews[email.mail_index] ?? 0 }
      : { attachment_id: input.attachment_id, offset: input.offset ?? 0, local_parse: input.local_parse ?? false }) };
  const args = { ...bundle, input: target,
    boundResult: (result, ref, observation, pageSpans) => fitReadResult(slot, input, result, ref, observation, measure, pageSpans) };
  if (target.local_parse && target.offset > 0) {
    const binding = { ...bundle, attachmentId: target.attachment_id, localParse: true };
    args.checkRawHash = rawSha256 => assertDailyAttachmentReadHash({ ...binding, rawSha256 });
    args.checkTextHash = textHash => assertDailyAttachmentReadHash({ ...binding, textHash });
  }
  try {
    const result = target.local_parse
      ? await readDailyEvidenceWithLocalParse(args)
      : readDailyEvidence(args);
    if (result.read_receipt && result.text?.length) {
      const opened = openEvidenceSession({ ...bundle, run_id: slot.run_id, report_date: slot.report_date });
      appendEvidenceReceipt({ ...bundle, evidence_session: opened.evidence_session_ref,
        signed_receipt: result.read_receipt, replacePriorAttachmentObservation: true });
    } else if (target.attachment_id && !target.local_parse && target.offset > 0) {
      assertDailyAttachmentReadHash({ ...bundle, attachmentId: target.attachment_id, textHash: result.text_hash ?? null });
    }
    return evidenceResponse(slot, input, result, result.evidence_ref, result.source_observation);
  } catch (error) {
    if (error.details?.reason_code === 'ATTACHMENT_CHANGED_AFTER_READ') {
      error.details.next_action = next('read', { ...targetForNextRead(input), offset: 0 });
    }
    throw error;
  }
}

function discardAttachmentEvidence(slot, bundle, attachmentId) {
  if (!bundle.briefing.emails.some(email => email.attachments?.some(item => item.attachment_id === attachmentId)))
    failure('SOURCE_NOT_AVAILABLE', 'Evidence reference does not belong to this run', { reason_code: 'EVIDENCE_REF_UNKNOWN' });
  const count = discardDailyAttachmentEvidence({ ...bundle, attachmentId });
  return project(slot, { attachment_id: attachmentId, discarded_receipts: count });
}

function targetForNextRead({ action: _action, ...input }) {
  return input;
}

function invalidAnalysis(path, reason, details = {}) {
  failure('INVALID_ARGUMENT', 'Correct the semantic decisions for this run', { validation_issues: [{ path, reason, ...details }] });
}

function requireOrderedMessages(expected, actual) {
  const sharedLength = Math.min(expected.length, actual.length);
  let message_offset = actual.slice(0, sharedLength).findIndex((message, index) => message.mail_index !== expected[index].mail_index);
  if (message_offset === -1) {
    if (expected.length === actual.length) return;
    message_offset = sharedLength;
  }
  invalidAnalysis('/analysis/messages', 'ORDERED_COVERAGE_REQUIRED', {
    expected_count: expected.length, actual_count: actual.length, message_offset,
    expected_mail_index: expected[message_offset]?.mail_index ?? null, actual_mail_index: actual[message_offset]?.mail_index ?? null,
  });
}

function requireOrderedShardSummaries(plan, shards) {
  const counts = { expected_count: requiredDailyShardSummaryCount(plan), actual_count: shards.length };
  if (counts.actual_count !== counts.expected_count) {
    invalidAnalysis('/analysis/shards', 'ORDERED_SHARDS_REQUIRED', { ...counts, rule: counts.expected_count === 0
      ? 'UNEXPECTED_SHARD_SUMMARIES' : 'SHARD_SUMMARY_COUNT_MISMATCH' });
  }
  const actual_shard_indices = shards.map(({ shard_index }) => shard_index);
  if (actual_shard_indices.some((index, position) => index !== position)) {
    invalidAnalysis('/analysis/shards', 'ORDERED_SHARDS_REQUIRED', {
      ...counts, rule: 'SHARD_SUMMARY_ORDER_MISMATCH', actual_shard_indices,
      expected_shard_indices: Array.from({ length: counts.expected_count }, (_, index) => index),
    });
  }
}

function assembleSemantic({ slot, bundle, semantic }) {
  const { briefing, context, plan } = bundle;
  const { actions, shards = [], ...decision } = semantic;
  const byIndex = new Map(briefing.emails.map(email => [email.mail_index, email]));
  requireOrderedMessages(briefing.emails, decision.messages);
  requireOrderedShardSummaries(plan, shards);
  const shard_results = shards.map(({ summary }, index) => {
    const shard = plan.shards[index];
    return { summary, shard_id: shard.shard_id, input_hash: shard.content_hash,
      message_ids: [...new Set(shard.parts.map(part => part.message_id))] };
  });
  const analysis = assembleDailyAnalysis({ briefing, context, semantic: { ...decision, context_fingerprint: context.fingerprint,
    actions: actions.map(({ mail_index, ...action }, index) => {
      const mail = byIndex.get(mail_index);
      if (!mail) invalidAnalysis(`/analysis/actions/${index}/mail_index`, 'MAIL_NOT_IN_RUN');
      return { priority: mail.level === 'P0' ? 'high' : 'normal', responsibility: null, outcome: null,
        existing_action: null, deadline_sources: [], ...action, message_id: mail.message_id };
    }) } });
  return { analysis: shards.length ? { ...analysis, shard_summaries: shards } : analysis, shard_results };
}

function checkedSeal(slot, bundle) {
  const analysis = readOptionalDailyJson(bundle.runtime.agentAnalysis);
  const evidence = readOptionalDailyJson(bundle.runtime.analysisEvidence);
  if (!analysis || !evidence || evidenceHash(analysis) !== slot.analysis_hash)
    failure('DAILY_ANALYSIS_NOT_SEALED', 'Current daily analysis and evidence have not both been sealed');
  verifySubmittedEvidence({ ...bundle, analysis, evidence });
  validateAnalysisAgainstBriefing(analysis, bundle.briefing, { context: bundle.context, evidence });
  return { analysis, evidence };
}

function requireShardCoverage(slot, plan, evidence) {
  if (plan.state !== 'sharded') return;
  const rangesByRef = new Map(evidence.refs.map(ref => [ref.ref_id, [...ref.read_ranges].sort((a, b) => a.start - b.start)]));
  function requireRead(part, offset, end) {
    failure('DAILY_SHARD_READ_REQUIRED', 'Read the missing part of this shard before submitting', {
      reason_code: 'SHARD_EVIDENCE_INCOMPLETE',
      next_action: next('read', { run_id: slot.run_id, section: 'body', mail_index: part.mail_index,
        offset, max_chars: Math.min(MAX_BODY_PAGE_CHARS, end - offset), max_bytes: MAX_PAGE_BYTES }),
    });
  }
  for (const { parts } of plan.shards) for (const part of parts) {
    let covered = part.start;
    for (const range of rangesByRef.get(`mail:${part.mail_index}`) ?? []) {
      if (covered >= part.end) break;
      if (range.start > covered) requireRead(part, covered, Math.min(range.start, part.end));
      covered = Math.max(covered, range.end);
    }
    if (covered < part.end) requireRead(part, covered, part.end);
  }
}

function restoreSeal(slot, bundle) {
  if (!slot.pending) return null;
  let sealed;
  try {
    sealed = checkedSeal(slot, bundle);
    slot.state = 'analysis_ready';
  } catch {
    slot.state = 'blocked';
    slot.reason_code = 'ANALYSIS_WRITE_INCOMPLETE';
  }
  try {
    if (slot.state === 'analysis_ready')
      recordPipelineEvent(bundle.db, { runId: slot.run_id, eventName: 'analysis_completed', ...dailyRunCounts(bundle) });
    delete slot.pending;
    saveDailyWorkflowSlot(slot);
  } catch {
    failure('DAILY_ANALYSIS_WRITE_INCOMPLETE', 'Analysis seal recovery must resume on this run',
      { failure_stage: 'write', business_write_started: true, next_action: runAction(slot, 'begin') });
  }
  return sealed;
}

function submittedReport(slot, bundle, analysis, options, extra = {}) {
  try {
    ensureLocalReport(slot, bundle.runtime, analysis, bundle.db);
    return readyForFinish(slot, options, extra);
  } catch (error) {
    error.details = { next_action: runAction(slot, 'status'), ...(error.details ?? {}),
      failure_stage: 'write', business_write_started: true };
    throw error;
  }
}

function rejectAnalysis(slot, data, rejection = null) {
  const issue = data.validation_issues?.[0];
  if (rejection || (issue && contentDigest(issue) !== contentDigest(slot.last_validation_issue ?? null))) {
    Object.assign(slot, rejection, { last_validation_issue: issue });
    saveDailyWorkflowSlot(slot);
  }
  let message = '按校验回执修正这批日报的分析。';
  if (issue?.rule === 'UNEXPECTED_SHARD_SUMMARIES')
    message = `这批邮件不用分组。删除多填的 ${issue.actual_count} 条分组摘要，沿用原批次重新提交。日报尚未生成或发送。`;
  if (issue?.rule === 'SHARD_SUMMARY_COUNT_MISMATCH')
    message = `这批日报需要 ${issue.expected_count} 条分组摘要，收到 ${issue.actual_count} 条。请按末页模板调整数量。`;
  if (issue?.rule === 'SHARD_SUMMARY_ORDER_MISMATCH')
    message = `请按末页模板排列分组摘要。期望编号 ${issue.expected_shard_indices.join('、')}，实际收到 ${issue.actual_shard_indices.join('、')}。`;
  if (issue?.reason === 'ORDERED_COVERAGE_REQUIRED' && Number.isInteger(issue.message_offset))
    message = `本批共 ${issue.expected_count} 封邮件，收到 ${issue.actual_count} 条分析。请从第 ${issue.message_offset + 1} 条开始核对邮件编号和顺序。`;
  if (issue?.reason === 'SHARD_SUMMARY_BUDGET_EXCEEDED')
    message = `分组摘要序列化后共 ${issue.actual_chars} 个字符，上限 ${issue.limit}。请缩短摘要后按原编号提交。`;
  if (issue?.reason === 'ANALYSIS_ACTION_PROVENANCE_FAILED')
    message = '行动项只能引用本批的 P0 或 P1 邮件。请核对对应的 mail_index。';
  if (issue?.reason === 'ACTION_EVIDENCE_WRONG_SOURCE')
    message = '请将回执所指字段改为该行动所属邮件的已读引用。';
  if (data.validation_issues?.some(isUnreadEvidence))
    message = '请补读回执所指字段引用的本批证据，或更正引用，再提交同一批分析。';
  failure('INVALID_ARGUMENT', message, data);
}

function isUnreadEvidence({ reason }) {
  return reason === 'ACTION_EVIDENCE_UNREAD' || reason === 'KNOWLEDGE_EVIDENCE_UNREAD';
}

function mayReplayRejection({ validation_issues = [] }) {
  return !validation_issues.some(issue => isUnreadEvidence(issue) || (issue.reason === 'ANALYSIS_IDENTITY_MISMATCH'
    && /^\/analysis\/knowledge_proposals\/\d+$/.test(issue.path)));
}

async function submitAnalysis(slot, bundle, semantic, options) {
  const digest = contentDigest(semantic);
  if (slot.request_hash === digest && SEALED_STATES.has(slot.state)) {
    const { analysis } = checkedSeal(slot, bundle);
    if (slot.state === 'analysis_ready') return submittedReport(slot, bundle, analysis, options, { replayed: true });
    return deliveryProgress(slot, options, { analysis_hash: slot.analysis_hash, replayed: true });
  }
  if (slot.state !== 'needs_analysis')
    failure('IDEMPOTENCY_CONFLICT', 'This run has already sealed a different analysis or is blocked');
  const repeatedRejection = slot.last_rejection?.hash === digest;
  if (repeatedRejection && mayReplayRejection(slot.last_rejection.data))
    rejectAnalysis(slot, slot.last_rejection.data);
  if (Object.keys(slot.previews).length !== bundle.briefing.emails.length)
    failure('DAILY_HANDOFF_INCOMPLETE', 'Read every handoff page before submitting', { next_action: runAction(slot, 'begin') });
  try {
    const { analysis, shard_results } = assembleSemantic({ slot, bundle, semantic });
    const read_receipts = listDailyEvidenceReceipts(bundle);
    await submitDailyAnalysisWithLocalParse({ ...bundle, analysis, shard_results, read_receipts,
      observedPreviews: slot.previews, analysisPath: bundle.runtime.agentAnalysis, evidencePath: bundle.runtime.analysisEvidence,
      validateReadEvidence: evidence => requireShardCoverage(slot, bundle.plan, evidence),
      onWriteStart: ({ analysis_hash, knowledge_screening, capture_contexts }) => {
        Object.assign(slot, { pending: true, request_hash: digest, analysis_hash, knowledge_screening, capture_contexts });
        saveDailyWorkflowSlot(slot);
      },
    });
  } catch (error) {
    if (slot.pending) failure('DAILY_ANALYSIS_WRITE_INCOMPLETE', 'Analysis write was interrupted; use begin to verify the seal',
      { failure_stage: 'write', business_write_started: true, next_action: runAction(slot, 'begin') });
    if (error.details?.reason_code === 'ATTACHMENT_CHANGED_AFTER_READ') {
      const { attachment_id, local_parse = true } = error.details;
      const mail = bundle.briefing.emails.find(item => item.attachments?.some(attachment => attachment.attachment_id === attachment_id));
      error.details = { ...error.details, next_action: mail ? runAction(slot, 'read', {
        section: 'attachment', mail_index: mail.mail_index, attachment_id, offset: 0, local_parse,
      }) : null };
      throw error;
    }
    if (error.code !== 'INVALID_ARGUMENT' && error.code !== 'CONTRACT_VALIDATION_FAILED' && !error.code?.startsWith('ANALYSIS_'))
      throw error;
    const issues = error.details?.validation_issues ?? error.data?.details?.slice(0, 12).map(issue => ({
      path: `/analysis${(issue.instancePath ?? '').replace(/^(\/actions\/\d+)\/message_id$/, '$1/mail_index')}`,
      reason: issue.reason ?? error.code,
    })) ?? [{ path: '/analysis', reason: error.code }];
    const inputIssues = issues.filter(issue => !isUnreadEvidence(issue));
    if (!inputIssues.length && issues.length) rejectAnalysis(slot, { failure_stage: 'validate', business_write_started: false,
      retryable_repair: false, validation_issues: issues, next_action: null });
    const attempts = Math.max(1, Math.min((slot.validation_attempts ?? 0) + (repeatedRejection ? 0 : 1), 2));
    const data = { failure_stage: 'validate', business_write_started: false, retryable_repair: attempts === 1,
      validation_issues: inputIssues,
      ...(inputIssues[0]?.rule === 'UNEXPECTED_SHARD_SUMMARIES' ? { repair: { op: 'remove', path: '/analysis/shards' } } : {}),
      next_action: attempts === 1 ? runAction(slot, 'submit') : null };
    rejectAnalysis(slot, data, { validation_attempts: attempts, last_rejection: { hash: digest, data } });
  }
  const sealed = restoreSeal(slot, bundle);
  if (!sealed) failure('DAILY_ANALYSIS_NOT_SEALED', 'Current daily analysis did not pass the seal check',
    { failure_stage: 'write', business_write_started: true });
  return submittedReport(slot, bundle, sealed.analysis, options);
}

function addReportPageAction(slot, data, maxBytes) {
  return { ...data, report_next_action: data.report_has_more
    ? runAction(slot, 'read', { section: 'report', offset: data.report_next_offset, max_bytes: maxBytes }) : null };
}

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

function reportSyncProgress(slot) {
  return slot.delivery?.report_sync_pending && slot.delivery.result?.verification?.scope === 'delivery'
    ? { report_sync_pending: true, next_action: runAction(slot, 'reconcile') } : {};
}

function blockedReportStatus(slot, options, extra) {
  const report = slot.reason_code === 'DAILY_DEPLOY_VERIFICATION_FAILED' ? storedReport(slot) : null;
  const sync = reportSyncProgress(slot);
  if (!report) return project(slot, { ...extra, ...sync });
  return reportView(slot, project(slot, { ...extra, ...sync, allowed_delivery: [], effects: slot.delivery?.effects ?? {},
    ...(sync.report_sync_pending ? { delivery_verification: slot.delivery.result.verification } : {}),
    verification: { scope: 'report', ok: true } }), report, options);
}

function knowledgeDecisionsRequired(slot, delivery) {
  return delivery.includes('knowledge')
    ? (slot.knowledge_screening ?? []).filter(candidate => candidate.eligible).map(candidate => candidate.proposal_id)
    : [];
}

function nextKnowledgeRead(slot, proposalIds) {
  const unread = proposalIds.find(proposalId => !Object.hasOwn(slot.knowledge_seen ?? {}, proposalId));
  return unread === undefined ? null : runAction(slot, 'read', { section: 'knowledge', proposal_id: unread });
}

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

function storedReport(slot) {
  if (!slot.report_hash) return null;
  const runtime = dailyWorkflowRunPaths(slot.run_id);
  const report = readOptionalDailyJson(slot.report_version === 2 ? runtime.reportV2 : runtime.report);
  if (!report || slot.report_hash !== contentDigest(report) || report.run_id !== slot.run_id || report.report_date !== slot.report_date)
    failure('DAILY_REPORT_MISMATCH', 'The stored report did not match the run');
  return report;
}

function dailyBatchSequence(db, slot) {
  let child = slot;
  const visited = new Set([child.run_id]);
  while (child.after_run_id) {
    if (visited.has(child.after_run_id)) return null;
    const parent = readDailyWorkflowSlot(slot.report_date, { runId: child.after_run_id });
    if (!parent || parent.account_hash !== slot.account_hash || parent.next_batch_run_id !== child.run_id
      || !matchesBatchReservation(parent, child) || !parent.report_hash || !isCommitted(db, parent)) return null;
    visited.add(parent.run_id);
    child = parent;
  }
  return visited.size;
}

function ensureLocalReport(slot, runtime, analysis, db = null, repairDelivery = null) {
  const prior = storedReport(slot);
  const report = prior && slot.report_version === 2 ? prior : makeDailyWorkflowReport(slot, analysis);
  if (!prior || slot.report_version !== 2) {
    atomicWriteJson(runtime.reportV2, report);
    Object.assign(slot, { report_version: 2, report_hash: contentDigest(report) });
    saveDailyWorkflowSlot(slot);
  }
  if (db && (!db.readonly || repairDelivery)) {
    try {
      const effects = slot.delivery?.effects ?? null;
      const indexed = repairDelivery && !repairDelivery.markdownPath ? resolveIndexedDailyWorkflowMarkdown(db, slot.run_id) : null;
      const persistedRun = upsertDailyReport(db, {
        runId: slot.run_id,
        reportDate: slot.report_date,
        afterRunId: slot.after_run_id ?? null,
        batchSequence: dailyBatchSequence(db, slot),
        sourceKind: 'daily_workflow',
        reportVersion: 2,
        report,
        reportHash: slot.report_hash,
        generatedAt: slot.delivery?.created_at || new Date().toISOString(),
        initialDelivery: slot.delivery ? {
          status: deriveDeliveryStatusFromEffects(effects, slot.state),
          effects,
          deliveredAt: slot.state === 'finished' ? readPipelineRun(db, slot.run_id)?.completedAt ?? null : null,
        } : null,
        ...repairDelivery,
        replaceMarkdown: Boolean(repairDelivery),
        ...(indexed ? { markdownRoot: indexed.file_root, markdownPath: indexed.file_path } : {}),
      });
      if (repairDelivery && persistedRun !== slot.run_id) throw new Error('Daily report index is unavailable');
    } catch (error) {
      if (repairDelivery)
        failure('DAILY_REPORT_SYNC_FAILED', '本地报告索引暂未同步。请沿同一批次重试对账。');
      console.warn('[daily-workflow] daily_reports persist skipped:', error?.message || error);
    }
  }
  return report;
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

async function finishReport(slot, bundle, input, observe, options) {
  if (!SEALED_STATES.has(slot.state))
    failure('DAILY_ANALYSIS_NOT_SEALED', 'Finish requires a sealed analysis for this run');
  const { analysis, evidence } = checkedSeal(slot, bundle);
  const decisions = input.knowledge_decisions ?? [];
  if (new Set(decisions.map(decision => decision.proposal_id)).size !== decisions.length)
    failure('INVALID_ARGUMENT', 'A knowledge candidate can have only one decision');
  const configured = input.action === 'reconcile' || input.mode === 'configured_delivery';
  const reconcileOnly = input.action === 'reconcile'
    || (configured && (options.historical || slot.state === 'reconcile'));
  if (!configured) {
    const report = ensureLocalReport(slot, bundle.runtime, analysis, bundle.db);
    return reportView(slot, project(slot, { effects: slot.delivery?.effects ?? {},
      verification: { scope: 'report', ok: true } }), report, options);
  }
  const result = await finishConfiguredDaily({ slot, bundle, observe,
    reconcileOnly, explicitReconcile: input.action === 'reconcile', resumeAllowed: !options.historical,
    inputs: { briefing: bundle.briefing, context: bundle.context, analysis, evidence },
    knowledgeDecisions: decisions, approvedComponents: input.approved_components,
    approvedAuthorizationHash: input.delivery_authorization_hash,
    validateNewDelivery: allowed => requireKnowledgeDecisions(slot, decisions, allowed),
    prepareReport: repairDelivery => ensureLocalReport(slot, bundle.runtime, analysis, bundle.db, repairDelivery),
    runKnowledge: (ledger, selected, mayWrite) =>
      applyDailyKnowledge({ slot, bundle, analysis, evidence, ledger, decisions: selected, mayWrite }),
  });
  return deliveryProgress(slot, options, result);
}

/**
 * Deterministic report body for a sealed run, for the coordinated entry that
 * returns ready-to-display text instead of another host writing turn. It reads
 * the same sealed analysis and evidence as the delivery path, renders through
 * the shared daily view model and never invents content.
 */
export function readDailyPresentation(runId, { runtime = paths, account = config.credentials.account ?? '' } = {}) {
  const date = workflowDateFromRun(runId);
  if (date === null) return null;
  const slot = readDailyWorkflowSlot(date, { runtime, account, runId });
  if (!slot?.analysis_hash) return null;
  let db;
  try { db = openReadOnlyDb(runtime.db); } catch { return null; }
  try {
    const bundle = verifiedBundle(db, slot, dailyWorkflowRunPaths(runId, runtime), account);
    const { analysis, evidence } = checkedSeal(slot, bundle);
    const artifact = buildMarkdownArtifact({ briefing: bundle.briefing, analysis, context: bundle.context, evidence,
      dailyWorkflowPresentation: true, presentationVersion: 2 });
    return artifact ? { markdown: artifact.markdown, filename: artifact.filename, presentation_version: 2 } : null;
  } catch {
    return null;
  } finally { db.close(); }
}

/**
 * The service drives one request. The caller supplies the exact envelope
 * measurement; state and evidence never travel through the host prompt.
 */
export async function runDailyWorkflow(input, { measure, observe = () => {}, now = new Date(), correlationId = null }) {
  const today = cstDateStr(now);
  const account = config.credentials.account ?? '';
  const requestedRun = input.run_id ?? input.after_run_id;
  const date = requestedRun ? workflowDateFromRun(requestedRun) : today;
  if (date === null) failure('INVALID_ARGUMENT', 'Invalid daily workflow run_id');
  if (date > today) failure('DAILY_RUN_EXPIRED', 'This daily workflow date is in the future');
  const historical = date < today;
  const reportOnly = input.action === 'finish' && input.mode !== 'configured_delivery';
  const options = { account, historical, measure, reportOnly, maxBytes: input.max_bytes ?? PAGE_BYTES };
  const initial = () => readDailyWorkflowSlot(date, { account, runId: input.run_id });
  if (input.action === 'status') {
    const requestedBefore = input.unfinished_reports_before;
    if (requestedBefore !== undefined) {
      if (!isValidDailyReportDate(requestedBefore) || requestedBefore > today || input.run_id)
        failure('INVALID_ARGUMENT', 'Invalid unfinished report cursor date');
      return { state: 'backlog', report_date: today, next_action: null, unfinished_reports: [],
        unfinished_reports_has_more: false, unfinished_reports_next_action: null, ...workflowBacklog(requestedBefore, account) };
    }
    const slot = initial();
    const backlog = !input.run_id ? workflowBacklog(today, account) : {};
    if (input.run_id && slot?.run_id !== input.run_id) failure('SOURCE_NOT_AVAILABLE', 'Daily run was not found');
    if (!slot) return { state: 'not_started', report_date: date, next_action: null, ...backlog };
    if (slot.state === 'starting' && historical) {
      const db = existsSync(paths.db) ? openReadOnlyDb(paths.db) : null;
      try {
        return project(slot, (db && isCommitted(db, slot)) || slot.after_run_id
          ? { next_action: runAction(slot, 'begin') }
          : { reason_code: 'UNCOMMITTED_WINDOW_EXPIRED' });
      } finally { db?.close(); }
    }
    if (canRetryPlan(slot))
      return project(slot, { ...backlog, state: 'starting', next_action: runAction(slot, 'begin') });
    if (wasOversized(slot)) return capacityBlockedReceipt(slot, backlog);
    if (wasInputRejected(slot)) return project(slot, { ...backlog, ...readRejectedAnalysisStatus(slot) });
    if (slot.state === 'needs_analysis' || slot.state === 'starting')
      return project(slot, { ...backlog, ...analysisStatus(slot) });
    if (['finishing', 'reconcile', 'finished'].includes(slot.state)) return deliveryProgress(slot, options, backlog);
    if (slot.state !== 'analysis_ready') return blockedReportStatus(slot, options, backlog);
    return readyForFinish(slot, options, backlog);
  }
  if (input.action === 'read' && input.section === 'report') {
    const slot = initial();
    if (slot?.run_id !== input.run_id) failure('SOURCE_NOT_AVAILABLE', 'Daily run was not found');
    return readReportPage(slot, input, options);
  }
  if (historical && input.action === 'read' && input.section === 'knowledge')
    failure('DAILY_RUN_EXPIRED', 'Historical daily runs permit local reporting and authorized delivery readback');
  return withDailyWorkflowGate(async () => {
    const previous = input.after_run_id ? readDailyWorkflowSlot(date, { account, runId: input.after_run_id }) : null;
    if (input.after_run_id && !previous) failure('SOURCE_NOT_AVAILABLE', 'The preceding daily run was not found');
    let slot = input.after_run_id ? null : initial();
    if (input.run_id && slot?.run_id !== input.run_id)
      failure('SOURCE_NOT_AVAILABLE', 'Daily run was not found', { reason_code: 'RUN_NOT_FOUND' });
    if (input.action === 'begin' && correlationId) {
      const targetRunId = previous ? previous.next_batch_run_id ?? null : slot?.run_id ?? null;
      assertDailyWorkflowCorrelationAvailable(correlationId, { account, runtime: paths, targetRunId });
    }
    if (slot && bindDailyWorkflowCorrelation(slot, correlationId, now)) saveDailyWorkflowSlot(slot);
    const discardEvidence = input.action === 'discard_attachment_evidence';
    const readOnlyDb = input.action === 'read' || discardEvidence;
    const runtimeDb = readOnlyDb ? openReadOnlyDb(paths.db) : getDb();
    try {
      if (previous) {
        slot = beginBacklogBatch(runtimeDb, previous, account, historical, { correlationId });
        if (bindDailyWorkflowCorrelation(slot, correlationId, now)) saveDailyWorkflowSlot(slot);
        input = { action: 'begin', run_id: slot.run_id, max_bytes: input.max_bytes };
      }
      const startingBatch = input.action === 'begin' && slot?.after_run_id && slot.state === 'starting';
      const recoveringRejection = input.action === 'begin' && input.run_id && !previous && wasInputRejected(slot);
      if (recoveringRejection) slot = recoverRejectedAnalysis(runtimeDb, slot, dailyWorkflowRunPaths(slot.run_id), account);
      if (historical && !startingBatch && !isCommitted(runtimeDb, slot) && !wasInputRejected(slot))
        failure('DAILY_RUN_EXPIRED', 'Only a committed historical window can be resumed',
          { reason_code: 'UNCOMMITTED_WINDOW_EXPIRED', ...(slot?.after_run_id ? { next_action: next('begin', {}) } : {}) });
      if (input.action === 'begin') {
        if (!slot) {
          initSchema(runtimeDb);
          checkNewDailyWindow(runtimeDb, today, account);
          slot = reserveDailyWorkflowSlot(today, account, paths, { correlationId });
        }
        if (canRetryPlan(slot)) recoverOversizedPlan(runtimeDb, slot, dailyWorkflowRunPaths(slot.run_id), account);
        if (slot.state === 'starting') {
          try { await prepareRun(runtimeDb, slot, dailyWorkflowRunPaths(slot.run_id), account, now); }
          catch (error) {
            if (!['DAILY_SNAPSHOT_MISMATCH', 'CONTRACT_VALIDATION_FAILED'].includes(error.code)) throw error;
            if (readPipelineRun(runtimeDb, slot.run_id)?.status === 'staging')
              failPipelineRun(runtimeDb, slot.run_id, 'Daily snapshot failed verification before its cursor was committed');
            Object.assign(slot, { state: 'blocked', reason_code: 'SNAPSHOT_MISMATCH' });
            saveDailyWorkflowSlot(slot);
          }
        }
      }
      const backlog = input.action === 'begin' && !input.run_id ? pendingReports(runtimeDb, today, account) : {};
      if (wasOversized(slot)) return capacityBlockedReceipt(slot, backlog);
      if (wasInputRejected(slot) && input.action !== 'discard_attachment_evidence')
        return project(slot, { ...backlog, ...rejectedAnalysisStatus(runtimeDb, slot) });
      if (input.action === 'reconcile' && slot.state === 'blocked' && slot.reason_code === 'DAILY_DEPLOY_VERIFICATION_FAILED'
        && reportSyncProgress(slot).report_sync_pending) {
        const bundle = verifiedBundle(runtimeDb, slot, dailyWorkflowRunPaths(slot.run_id), account);
        const { analysis } = checkedSeal(slot, bundle);
        repairFinalDailyReportIndex(slot, bundle,
          delivery => ensureLocalReport(slot, bundle.runtime, analysis, bundle.db, delivery));
        return blockedReportStatus(slot, options, { delivery_verification: slot.delivery.result.verification });
      }
      if (['empty', 'blocked'].includes(slot.state)) {
        if (discardEvidence) failure('SOURCE_NOT_AVAILABLE', 'This run does not accept evidence changes');
        return blockedReportStatus(slot, options, backlog);
      }
      const bundle = verifiedBundle(runtimeDb, slot, dailyWorkflowRunPaths(slot.run_id), account);
      if (readOnlyDb && slot.pending)
        failure('DAILY_ANALYSIS_RECOVERY_REQUIRED', 'Resume this run before changing or reading evidence',
          { next_action: runAction(slot, 'begin') });
      const recovered = restoreSeal(slot, bundle);
      if (slot.state === 'blocked') return project(slot, backlog);
      if (input.action === 'begin') {
        if (['finishing', 'reconcile', 'finished'].includes(slot.state)) return deliveryProgress(slot, options, backlog);
        if (slot.state !== 'analysis_ready') return pageHandoff(slot, bundle, input, measure, backlog);
        const { analysis } = recovered ?? checkedSeal(slot, bundle);
        ensureLocalReport(slot, bundle.runtime, analysis, bundle.db);
        return readyForFinish(slot, options, backlog);
      }
      if (input.action === 'submit') return await submitAnalysis(slot, bundle, input.analysis, options);
      if (input.action === 'finish' || input.action === 'reconcile') return await finishReport(slot, bundle, input, observe, options);
      if (input.section === 'knowledge' && slot.state === 'analysis_ready') {
        const { analysis } = checkedSeal(slot, bundle);
        const candidate = readDailyKnowledgeCandidate({ slot, bundle, analysis, proposalId: input.proposal_id });
        return readyForFinish(slot, options, candidate, { includeReport: false });
      }
      if (slot.state !== 'needs_analysis') failure('DAILY_ALREADY_ANALYZED', 'Evidence collection is sealed for this run');
      if (discardEvidence) return discardAttachmentEvidence(slot, bundle, input.attachment_id);
      if (input.section === 'handoff') return pageHandoff(slot, bundle, input, measure);
      if (input.section === 'tasks') return pageTasks(slot, bundle, input, measure);
      if (input.section === 'attachments') return pageAttachments(slot, bundle, input, measure);
      return await readSource(slot, bundle, input, measure);
    } finally {
      if (readOnlyDb) runtimeDb.close();
      else closeDb();
    }
  });
}
