import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { atomicWriteJson } from '../artifacts/builders.js';
import { contentDigest } from '../cli/agent-result.js';
import { config } from '../config.js';
import { cstDateStr } from '../util.js';
import { paths } from '../paths.js';
import { readDailyPresentation, runDailyWorkflow } from './daily-workflow.js';
import {
  assertDailyWorkflowCorrelationAvailable, correlationIdsFor, dailyWorkflowError, dailyWorkflowRunPaths,
  mergeDailyWorkflowCorrelation, readDailyWorkflowSlot, readOptionalDailyJson, saveDailyWorkflowSlot,
  scanDailyWorkflowSlots, withDailyWorkflowGate, withDailyWorkflowStepGate, workflowDateFromRun,
} from './daily-workflow-state.js';
import {
  COORDINATE_LIMITS, SEMANTIC_PACKET_CONTRACT, SEMANTIC_PACKET_VERSION, assertSemanticPacket, buildSemanticPacket,
  evidenceRoundState, isValidCorrelationId, isValidPacketId, normalizeDecision, packetDigest, validateEvidenceRequest,
} from './daily-workflow-semantic.js';

/**
 * Coordinated entry for the daily report.
 *
 * The host calls `start`, receives a programmatically pre-processed packet
 * (triage, thread/subject groups, deadline signals, context-bounded work plan),
 * then calls `step` with either an evidence request or one structured decision.
 * Mechanical work stays here: preparing the window, caching the merged packet,
 * enforcing byte budgets before issuing read receipts, batching mandatory shard
 * reads, sealing through the existing service and returning a ready-to-display
 * report.
 */

const HANDOFF_PAGE_BYTES = 32768;
const COLLECT_BYTES = COORDINATE_LIMITS.maxPacketBytes;
const SETTLED_STATES = new Set(['analysis_ready', 'finishing', 'reconcile', 'finished']);
const MAX_HANDOFF_PAGES = 64;
const MAX_ATTACHMENT_PAGES = 16;
const MAX_TASK_PAGES = 16;
const MIN_ITEM_BUDGET_BYTES = 1536;
const ENVELOPE_SAFETY_BYTES = 256;
const REPORT_DETAIL_KEYS = Object.freeze([
  'report', 'report_records', 'report_has_more', 'report_next_offset', 'report_next_action',
  'presentation_hints', 'presentation_hints_omitted',
]);
const PUBLIC_BLOCKED_KEYS = Object.freeze([
  'run_id', 'report_date', 'state', 'counts', 'cursor', 'reason_code', 'delivery_block',
  'remaining_inbound', 'analysis_capacity', 'after_run_id', 'recovery', 'verification',
  'delivery_verification', 'effects', 'allowed_delivery', 'delivery_targets',
  'delivery_authorization_hash', 'analysis_hash', 'knowledge_screening',
  'knowledge_decisions_required', 'last_validation_issue', 'report_sync_pending',
  ...REPORT_DETAIL_KEYS, 'next_batch_action', 'next_action',
]);

function fail(code, message, details = {}) {
  throw dailyWorkflowError(code, message, details);
}

function defaultMeasure(data) {
  return Buffer.byteLength(`${JSON.stringify(data)}\n`);
}

function pageBytes(input) {
  const requested = input.max_bytes;
  return Number.isSafeInteger(requested) && requested >= 512
    ? Math.min(requested, COORDINATE_LIMITS.maxPacketBytes) : HANDOFF_PAGE_BYTES;
}

function zeroCounts() {
  return { total: 0, p0: 0, p1: 0, p2: 0 };
}

function stepAction(runId, packetId) {
  return { action: 'coordinate', args: { operation: 'step', run_id: runId, packet_id: packetId } };
}

function retryStepAction(runId, packetId, limit) {
  const nextLimit = Math.min(COORDINATE_LIMITS.maxPacketBytes, Math.max(limit * 2, 2048));
  if (nextLimit <= limit) return null;
  return { action: 'coordinate', args: {
    operation: 'step', run_id: runId, packet_id: packetId,
    max_bytes: nextLimit,
  } };
}

function continueAction(runId) {
  return { action: 'coordinate', args: { operation: 'resume', run_id: runId } };
}

function coordinateBatchAction(data, ctx) {
  const afterRunId = data?.next_batch_action?.args?.after_run_id;
  if (!afterRunId) return null;
  return {
    action: 'coordinate',
    args: { operation: 'start', after_run_id: afterRunId, max_bytes: pageBytes(ctx.input) },
  };
}

function sameRunAction(action, runId) {
  if (!action || typeof action !== 'object' || Array.isArray(action) || typeof action.action !== 'string') return null;
  const args = action.args && typeof action.args === 'object' ? action.args : {};
  return args.run_id === runId || args.after_run_id === runId ? action : null;
}

function coordinatedRecovery(action, runId) {
  const same = sameRunAction(action, runId);
  if (!same) return null;
  return same.action === 'begin' ? continueAction(runId) : same;
}

function terminalContinuation(data, runId, ctx, { batch = false, actions = null } = {}) {
  const direct = coordinatedRecovery(data?.next_action, runId);
  if (direct && (!actions || actions.includes(direct.action))) return direct;
  const recovery = coordinatedRecovery(data?.recovery?.next_action, runId);
  if (recovery && (!actions || actions.includes(recovery.action))) return recovery;
  return batch && ctx ? coordinateBatchAction(data, ctx) : null;
}

function stripReportDetails(data) {
  const result = { ...data };
  for (const key of REPORT_DETAIL_KEYS) delete result[key];
  return result;
}

function pickReportDetails(data) {
  const result = {};
  for (const key of REPORT_DETAIL_KEYS) {
    if (Object.hasOwn(data, key)) result[key] = data[key];
  }
  return result;
}

function publicBlockedPage(data) {
  const result = {};
  for (const key of PUBLIC_BLOCKED_KEYS) {
    if (Object.hasOwn(data ?? {}, key)) result[key] = data[key];
  }
  return result;
}

function dropEmptyTerminalHints(data) {
  const result = { ...data };
  if (Array.isArray(result.knowledge_screening) && !result.knowledge_screening.length) delete result.knowledge_screening;
  return result;
}

function compactTerminalVerification(result, key) {
  const verification = result[key];
  if (!verification || typeof verification !== 'object' || !Array.isArray(verification.checks)) return;
  const { checks, ...summary } = verification;
  result[key] = {
    ...summary,
    checks_omitted: true,
    checks_total: checks.length,
  };
}

function compactTerminalMetadata(data) {
  const result = dropEmptyTerminalHints(data);
  compactTerminalVerification(result, 'verification');
  compactTerminalVerification(result, 'delivery_verification');
  return result;
}

function reportReadRecoveryAction(runId, limit) {
  return { action: 'read', args: {
    run_id: runId, section: 'report', offset: 0,
    max_bytes: Math.min(COORDINATE_LIMITS.maxPacketBytes, Math.max(HANDOFF_PAGE_BYTES, limit * 2)),
  } };
}

/**
 * Keep every coordinator terminal envelope inside the caller's byte budget.
 * Prefer the complete display presentation; shed only the separately paged
 * structured report first. If the presentation itself cannot fit, return a
 * bounded structured report with `presentation_omitted: true` so the host can
 * render through `report_next_action` instead of receiving a truncated result.
 */
async function boundedTerminalResponse(base, ctx, { presentation = null, runId = base.run_id } = {}) {
  const limit = pageBytes(ctx.input);
  const presented = presentation ? { ...base, presentation } : base;
  if (ctx.measure(presented) <= limit) return presented;
  const metadata = stripReportDetails(base);
  if (presentation) {
    const withoutReport = stripReportDetails(presented);
    if (ctx.measure(withoutReport) <= limit) return withoutReport;
  }
  let omitted = presentation
    ? { ...metadata, presentation_omitted: true, report_next_action: reportReadRecoveryAction(runId, limit) }
    : metadata;
  if (ctx.measure(omitted) > limit) {
    const compact = compactTerminalMetadata(metadata);
    omitted = presentation
      ? { ...compact, presentation_omitted: true, report_next_action: reportReadRecoveryAction(runId, limit) }
      : compact;
  }
  if (ctx.measure(omitted) > limit) {
    fail('OUTPUT_BUDGET_TOO_SMALL', 'Byte budget cannot hold the daily terminal response', {
      run_id: runId, state: base.state, max_bytes_limit: COORDINATE_LIMITS.maxPacketBytes,
      ...(limit < COORDINATE_LIMITS.maxPacketBytes ? {
        next_action: { action: 'coordinate', args: {
          operation: 'resume', run_id: runId,
          max_bytes: Math.min(COORDINATE_LIMITS.maxPacketBytes,
            Math.max(limit * 2, COORDINATE_LIMITS.defaultPacketBytes)),
        } },
      } : {}),
    });
  }
  let budget = limit;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let read;
    try {
      read = await ctx.call({ action: 'read', run_id: runId, section: 'report', offset: 0, max_bytes: budget });
    } catch (error) {
      if (error?.code === 'OUTPUT_BUDGET_TOO_SMALL' || error?.code === 'DAILY_REPORT_NOT_READY') return omitted;
      throw error;
    }
    const candidate = { ...omitted, ...pickReportDetails(read) };
    const over = ctx.measure(candidate) - limit;
    if (over <= 0) return candidate;
    const reduced = budget - over - ENVELOPE_SAFETY_BYTES;
    if (reduced < 512) break;
    budget = reduced;
  }
  return omitted;
}

function wirePacket(packet, records, nextStart, pageStart, maxBytes, packetBytes,
  { includePreprocessed = true, tasks = [], nextTaskStart = null, taskStart = 0 } = {}) {
  const totalTasks = Array.isArray(packet.existing_tasks) ? packet.existing_tasks.length : 0;
  const continues = nextStart !== null || nextTaskStart !== null;
  const nextAction = continues
    ? { action: 'coordinate', args: {
      operation: 'read', run_id: packet.run_id, packet_id: packet.packet_id,
      page_start: nextStart ?? packet.mails.length,
      ...(totalTasks ? { task_page_start: nextTaskStart ?? totalTasks } : {}),
      max_bytes: maxBytes,
    } }
    : stepAction(packet.run_id, packet.packet_id);
  const taskContext = totalTasks || packet.task_context ? {
    ...(packet.task_context ?? {}),
    ...(totalTasks ? { total: totalTasks } : {}),
    next_action: nextTaskStart !== null ? nextAction : null,
  } : null;
  return {
    contract: SEMANTIC_PACKET_CONTRACT,
    packet_id: packet.packet_id,
    ...(packet.correlation_id ? { correlation_id: packet.correlation_id } : {}),
    run_id: packet.run_id,
    report_date: packet.report_date,
    cursor: packet.cursor,
    counts: packet.counts,
    mails: records,
    page: { page_start: pageStart, next_start: nextStart, has_more: continues,
      max_bytes: maxBytes, packet_bytes: packetBytes },
    analysis_plan: packet.analysis_plan,
    ...(pageStart === 0 && taskStart === 0 && includePreprocessed && packet.preprocessed
      ? { preprocessed: packet.preprocessed } : {}),
    template: packet.template,
    ...(tasks.length ? { existing_tasks: tasks } : {}),
    ...(taskContext ? { task_context: taskContext } : {}),
    next_action: nextAction,
  };
}

function analyzeResponse(wire, extra = null) {
  return { step: 'analyze', state: 'needs_analysis', ...wire, ...(extra ?? {}) };
}

/**
 * Page the merged material by the envelope budget using binary search (O(log N)
 * serializations instead of O(N^2)). The packet id stays identical across pages.
 * Existing tasks page alongside mails under the same continuation. On page 0
 * under a tight budget, gracefully shed optional `preprocessed` before failing
 * OUTPUT_BUDGET_TOO_SMALL. Collected `existing_tasks` are material decisions
 * depend on, so they are never silently discarded.
 */
function packetResponse(packet, { pageStart = 0, taskPageStart, maxBytes, measure, extra = null }) {
  const tasks = Array.isArray(packet.existing_tasks) ? packet.existing_tasks : [];
  const taskStart = Number.isSafeInteger(taskPageStart) ? taskPageStart : (pageStart === 0 ? 0 : tasks.length);
  if (taskStart < 0 || taskStart > tasks.length)
    fail('INVALID_ARGUMENT', 'task_page_start is outside this packet', { reason_code: 'PACKET_TASK_PAGE_OUT_OF_RANGE' });
  if (!Number.isSafeInteger(pageStart) || pageStart < 0 || pageStart > packet.mails.length
    || (pageStart === packet.mails.length && taskStart >= tasks.length))
    fail('INVALID_ARGUMENT', 'page_start is outside this packet', { reason_code: 'PACKET_PAGE_OUT_OF_RANGE' });
  const packetBytes = measure(analyzeResponse(wirePacket(
    packet, packet.mails, null, 0, maxBytes, 0, { tasks, nextTaskStart: null, taskStart: 0 },
  )));
  const remainingMails = packet.mails.slice(pageStart);
  const remainingTasks = tasks.slice(taskStart);
  const build = (mailCount, taskCount, opts = {}) => {
    const nextStart = mailCount < remainingMails.length ? pageStart + mailCount : null;
    const nextTaskStart = taskCount < remainingTasks.length ? taskStart + taskCount : null;
    return analyzeResponse(wirePacket(
      packet, remainingMails.slice(0, mailCount), nextStart, pageStart, maxBytes, packetBytes,
      { ...opts, tasks: remainingTasks.slice(0, taskCount), nextTaskStart, taskStart },
    ), extra);
  };

  const tryLayout = (opts = {}) => {
    if (!remainingTasks.length) {
      if (!remainingMails.length) return null;
      if (measure(build(remainingMails.length, 0, opts)) <= maxBytes) return build(remainingMails.length, 0, opts);
      let lo = 1;
      let hi = remainingMails.length - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (measure(build(mid, 0, opts)) <= maxBytes) { best = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      return best ? build(best, 0, opts) : null;
    }
    if (measure(build(remainingMails.length, remainingTasks.length, opts)) <= maxBytes)
      return build(remainingMails.length, remainingTasks.length, opts);
    if (measure(build(0, remainingTasks.length, opts)) <= maxBytes) {
      let lo = 1;
      let hi = remainingMails.length - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (measure(build(mid, remainingTasks.length, opts)) <= maxBytes) { best = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      return build(best, remainingTasks.length, opts);
    }
    let lo = 1;
    let hi = remainingTasks.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (measure(build(0, mid, opts)) <= maxBytes) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return best ? build(0, best, opts) : null;
  };

  const primary = tryLayout();
  if (primary) return primary;
  if (pageStart === 0 && taskStart === 0 && packet.preprocessed) {
    const bare = tryLayout({ includePreprocessed: false });
    if (bare) return bare;
  }
  const retryBytes = Math.min(COORDINATE_LIMITS.maxPacketBytes, Math.max(2048, maxBytes * 2));
  fail('OUTPUT_BUDGET_TOO_SMALL', 'Byte budget cannot hold the next packet item', {
    run_id: packet.run_id, packet_id: packet.packet_id, max_bytes_limit: COORDINATE_LIMITS.maxPacketBytes,
    ...(retryBytes > maxBytes ? { next_action: { action: 'coordinate', args: {
      operation: 'read', run_id: packet.run_id, packet_id: packet.packet_id, page_start: pageStart,
      ...(tasks.length ? { task_page_start: taskStart } : {}), max_bytes: retryBytes,
    } } } : {}),
  });
  return null;
}

function slotFor(runId, ctx, { required = true } = {}) {
  const date = workflowDateFromRun(runId);
  if (date === null) fail('INVALID_ARGUMENT', 'Invalid daily workflow run_id');
  if (date > ctx.today) fail('DAILY_RUN_EXPIRED', 'This daily workflow date is in the future');
  const slot = readDailyWorkflowSlot(date, { runtime: paths, account: ctx.account, runId });
  if (!slot && required) fail('SOURCE_NOT_AVAILABLE', 'Daily run was not found', { reason_code: 'RUN_NOT_FOUND' });
  return slot;
}

function scanSlots(ctx) {
  return scanDailyWorkflowSlots({ account: ctx.account });
}

function matchingCorrelatedSlots(correlationId, ctx) {
  return scanSlots(ctx).filter(slot => correlationIdsFor(slot.coordination).includes(correlationId));
}

function resolveSlot(input, ctx, { required = true } = {}) {
  if (input.run_id) {
    if (input.correlation_id && !['start', 'resume'].includes(ctx.input?.operation)) {
      if (!isValidCorrelationId(input.correlation_id))
        fail('INVALID_ARGUMENT', 'Invalid host correlation id', { reason_code: 'CORRELATION_ID_INVALID' });
      const conflict = matchingCorrelatedSlots(input.correlation_id, ctx).find(slot => slot.run_id !== input.run_id);
      if (conflict)
        fail('IDEMPOTENCY_CONFLICT', 'This host correlation id is already bound to another daily run', {
          reason_code: 'CORRELATION_ID_CONFLICT', existing_run_id: conflict.run_id, run_id: input.run_id,
        });
    }
    return slotFor(input.run_id, ctx, { required });
  }
  if (input.correlation_id) {
    if (!isValidCorrelationId(input.correlation_id))
      fail('INVALID_ARGUMENT', 'Invalid host correlation id', { reason_code: 'CORRELATION_ID_INVALID' });
    const matches = matchingCorrelatedSlots(input.correlation_id, ctx);
    if (matches.length > 1)
      fail('IDEMPOTENCY_CONFLICT', 'This host correlation id belongs to more than one daily run', {
        reason_code: 'CORRELATION_ID_CONFLICT',
        run_ids: matches.map(slot => slot.run_id),
      });
    const slot = matches[0] ?? null;
    if (!slot && required) fail('SOURCE_NOT_AVAILABLE', 'No daily run matches this correlation id', { reason_code: 'RUN_NOT_FOUND' });
    return slot;
  }
  if (required) fail('INVALID_ARGUMENT', 'run_id or correlation_id is required', { reason_code: 'RUN_NOT_FOUND' });
  return null;
}

/**
 * Fingerprint of the immutable slot inputs. Including `slot.fingerprint` ensures
 * any briefing/window change invalidates cached packets and trusted steps.
 */
function slotSourceDigest(slot) {
  const body = {
    state: slot.state,
    fingerprint: slot.fingerprint ?? null,
    cursor: slot.cursor ?? null,
    counts: slot.counts ?? null,
    previews: slot.previews ?? {},
  };
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

function packetCachePath(runId) {
  return join(dailyWorkflowRunPaths(runId).folder, 'coordinate-packet.json');
}

function writeCachedPacket(packet) {
  try {
    atomicWriteJson(packetCachePath(packet.run_id), packet);
  } catch { /* Cache write failure is non-fatal; callers fall back to rebuildPacket. */ }
}

function readCachedPacket(slot, { ignoreState = false } = {}) {
  const coordination = slot?.coordination;
  if (!coordination?.packet_id) return null;
  if (!ignoreState && coordination.packet_version !== SEMANTIC_PACKET_VERSION) return null;
  if (!ignoreState && coordination.source_digest !== slotSourceDigest(slot)) return null;
  try {
    const cached = readOptionalDailyJson(packetCachePath(slot.run_id));
    if (cached && cached.packet_id === coordination.packet_id && cached.run_id === slot.run_id
      && (!coordination.packet_digest || packetDigest(cached) === coordination.packet_digest)) {
      return cached;
    }
  } catch { /* Damaged cache falls back to rebuildPacket. */ }
  return null;
}

function requiredBodyReads(packet) {
  if (packet.analysis_plan?.state !== 'sharded') return [];
  const reads = [];
  for (const mail of packet.mails) {
    const from = Number.isSafeInteger(mail.preview_end) ? mail.preview_end : 0;
    const total = Number.isSafeInteger(mail.total_chars) ? mail.total_chars : from;
    const parts = Array.isArray(mail.shards) ? mail.shards : [];
    const ranges = parts.length ? parts.map(({ start, end }) => [Number(start) || 0, Number(end) || 0]) : [[from, total]];
    for (const [start, end] of ranges) {
      // Chunk ranges exceeding evidenceChars so super-long mails never fall
      // back to the legacy single-read loop.
      const fromOffset = Math.max(start, from);
      for (let offset = fromOffset; offset < end; offset += COORDINATE_LIMITS.evidenceChars) {
        reads.push({
          mail_index: mail.mail_index,
          offset,
          max_chars: Math.min(COORDINATE_LIMITS.evidenceChars, end - offset),
        });
      }
    }
  }
  return reads;
}

function sameReads(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length
    && left.every((item, index) => item.mail_index === right[index].mail_index
      && item.offset === right[index].offset && item.max_chars === right[index].max_chars);
}

/** Minimal packet projection from coordination metadata for trusted decision steps or replay checks. */
function packetFromCoordination(slot, { requirePacketId = null, ignoreState = false } = {}) {
  const coordination = slot.coordination;
  if (!coordination?.packet_id) return null;
  if (requirePacketId && coordination.packet_id !== requirePacketId) return null;
  if (!ignoreState && coordination.packet_version !== SEMANTIC_PACKET_VERSION) return null;
  if (!ignoreState && coordination.source_digest !== slotSourceDigest(slot)) return null;
  if (!Array.isArray(coordination.mail_indexes) || !coordination.analysis_plan) return null;
  const levels = coordination.mail_levels && typeof coordination.mail_levels === 'object' ? coordination.mail_levels : {};
  return {
    contract: SEMANTIC_PACKET_CONTRACT, packet_id: coordination.packet_id,
    ...(coordination.correlation_id ? { correlation_id: coordination.correlation_id } : {}),
    run_id: slot.run_id, report_date: slot.report_date, cursor: slot.cursor ?? null, counts: slot.counts ?? null,
    analysis_plan: coordination.analysis_plan,
    mails: coordination.mail_indexes.map((mail_index) => ({ mail_index, level: levels[mail_index] ?? null })),
  };
}

async function recordCorrelation(runId, reportDate, correlationId, ctx) {
  if (!runId || !reportDate || !correlationId) return;
  return withDailyWorkflowGate(async () => {
    const slot = readDailyWorkflowSlot(reportDate, { runtime: paths, account: ctx.account, runId });
    if (!slot) return;
    assertDailyWorkflowCorrelationAvailable(correlationId, {
      account: ctx.account, runtime: paths, targetRunId: runId,
    });
    const existing = slot.coordination && typeof slot.coordination === 'object' ? slot.coordination : {};
    const merged = mergeDailyWorkflowCorrelation(existing, correlationId);
    if (!merged.primary) return;
    const beforeAliases = correlationIdsFor(existing).filter(id => id !== merged.primary);
    if (existing.correlation_id === merged.primary
      && beforeAliases.length === merged.aliases.length
      && beforeAliases.every((id, index) => id === merged.aliases[index])) return;
    const next = { ...existing, correlation_id: merged.primary, updated_at: new Date(ctx.now).toISOString() };
    if (merged.aliases.length) next.correlation_ids = merged.aliases;
    else delete next.correlation_ids;
    slot.coordination = next;
    saveDailyWorkflowSlot(slot);
  });
}

async function advanceRequiredReads(runId, cursor, ctx, { offset = null } = {}) {
  return withDailyWorkflowGate(async () => {
    const slot = readDailyWorkflowSlot(workflowDateFromRun(runId), { runtime: paths, account: ctx.account, runId });
    if (!slot?.coordination) return 0;
    slot.coordination = {
      ...slot.coordination,
      required_cursor: cursor,
      required_offset: Number.isSafeInteger(offset) ? offset : null,
      updated_at: new Date(ctx.now).toISOString(),
    };
    saveDailyWorkflowSlot(slot);
    return cursor;
  });
}

async function recordCoordination(packet, ctx) {
  return withDailyWorkflowGate(async () => {
    const slot = readDailyWorkflowSlot(packet.report_date, { runtime: paths, account: ctx.account, runId: packet.run_id });
    if (!slot) return;
    const existing = slot.coordination && typeof slot.coordination === 'object' ? slot.coordination : {};
    const reads = requiredBodyReads(packet);
    const preserved = sameReads(existing.required_reads, reads);
    const preservedCursor = preserved
      ? Math.min(Number.isSafeInteger(existing.required_cursor) ? existing.required_cursor : 0, reads.length) : 0;
    const preservedOffset = preserved && preservedCursor < reads.length && Number.isSafeInteger(existing.required_offset)
      ? existing.required_offset : null;
    const next = {
      ...existing,
      packet_version: SEMANTIC_PACKET_VERSION,
      packet_id: packet.packet_id,
      packet_digest: packetDigest(packet),
      source_digest: slotSourceDigest(slot),
      mail_indexes: packet.mails.map(({ mail_index }) => mail_index),
      mail_levels: Object.fromEntries(packet.mails.map(({ mail_index, level }) => [mail_index, level ?? null])),
      analysis_plan: packet.analysis_plan,
      required_reads: reads,
      required_cursor: preservedCursor,
      required_offset: preservedOffset,
      evidence_rounds: Number.isSafeInteger(existing.evidence_rounds) ? existing.evidence_rounds : 0,
      updated_at: new Date(ctx.now).toISOString(),
    };
    slot.coordination = next;
    saveDailyWorkflowSlot(slot);
    writeCachedPacket(packet);
  });
}

async function bumpEvidenceRounds(runId, ctx) {
  return withDailyWorkflowGate(async () => {
    const date = workflowDateFromRun(runId);
    const slot = readDailyWorkflowSlot(date, { runtime: paths, account: ctx.account, runId });
    if (!slot) return 0;
    const existing = slot.coordination && typeof slot.coordination === 'object' ? slot.coordination : {};
    const rounds = (Number.isSafeInteger(existing.evidence_rounds) ? existing.evidence_rounds : 0) + 1;
    slot.coordination = { ...existing, evidence_rounds: rounds, updated_at: new Date(ctx.now).toISOString() };
    saveDailyWorkflowSlot(slot);
    return rounds;
  });
}

async function collectHandoff(first, ctx) {
  let page = first;
  const mails = [...(first.mails ?? [])];
  const tasks = [];
  const seenTasks = new Set();
  const addTasks = records => {
    for (const task of Array.isArray(records) ? records : []) {
      if (!task || typeof task !== 'object') continue;
      const key = Number.isSafeInteger(task.action_id) ? `id:${task.action_id}` : JSON.stringify(task);
      if (seenTasks.has(key)) continue;
      seenTasks.add(key);
      tasks.push(task);
    }
  };
  addTasks(first.existing_tasks);
  let taskContext = first.task_context ?? null;
  for (let pages = 1; page.next_action?.action === 'read'; pages += 1) {
    if (pages >= MAX_HANDOFF_PAGES)
      fail('DAILY_HANDOFF_INCOMPLETE', 'The handoff did not finish within its page bound', { reason_code: 'HANDOFF_PAGE_LIMIT' });
    page = await ctx.call({ action: 'read', ...page.next_action.args });
    mails.push(...(page.mails ?? []));
    addTasks(page.existing_tasks);
    if (page.task_context) taskContext = page.task_context;
  }
  if (page.next_action && page.next_action.action !== 'submit')
    fail('DAILY_HANDOFF_INCOMPLETE', 'The handoff returned an unsupported continuation', {
      reason_code: 'HANDOFF_PAGE_INVALID', run_id: page.run_id,
    });
  for (const mail of mails) {
    let nextAtt = mail.attachments_next_action;
    let attPages = 0;
    const attachments = new Map();
    for (const attachment of mail.attachments ?? []) {
      if (attachment && Number.isSafeInteger(attachment.attachment_id))
        attachments.set(attachment.attachment_id, attachment);
    }
    while (nextAtt?.action === 'read') {
      if (attPages >= MAX_ATTACHMENT_PAGES)
        fail('DAILY_HANDOFF_INCOMPLETE', 'The attachment list did not finish within its page bound', {
          reason_code: 'ATTACHMENT_PAGE_LIMIT', run_id: page.run_id, mail_index: mail.mail_index,
        });
      attPages += 1;
      const attPage = await ctx.call({ action: 'read', ...nextAtt.args });
      if (Array.isArray(attPage.attachments)) {
        for (const attachment of attPage.attachments) {
          if (attachment && Number.isSafeInteger(attachment.attachment_id))
            attachments.set(attachment.attachment_id, attachment);
        }
      }
      nextAtt = attPage.next_action;
    }
    if (nextAtt)
      fail('DAILY_HANDOFF_INCOMPLETE', 'The attachment list returned an unsupported continuation', {
        reason_code: 'ATTACHMENT_PAGE_INVALID', run_id: page.run_id, mail_index: mail.mail_index,
      });
    if (mail.attachments_next_action) {
      mail.attachments = [...attachments.values()];
      delete mail.attachments_next_action;
      delete mail.attachment_count;
    }
  }
  let nextTask = taskContext?.next_action;
  let taskPages = 0;
  while (nextTask?.action === 'read') {
    if (taskPages >= MAX_TASK_PAGES)
      fail('DAILY_HANDOFF_INCOMPLETE', 'Existing task pages did not finish within the handoff bound', {
        reason_code: 'TASK_PAGE_LIMIT', run_id: page.run_id,
      });
    taskPages += 1;
    const taskPage = await ctx.call({ action: 'read', ...nextTask.args });
    addTasks(taskPage.existing_tasks);
    if (taskContext && Number.isSafeInteger(taskPage.total)) taskContext.total = taskPage.total;
    nextTask = taskPage.next_action;
  }
  if (nextTask)
    fail('DAILY_HANDOFF_INCOMPLETE', 'Existing task pages returned an unsupported continuation', {
      reason_code: 'TASK_PAGE_INVALID', run_id: page.run_id,
    });
  if (taskContext) taskContext = { ...taskContext, total: taskContext.total ?? tasks.length, next_action: null };
  return { page, mails, tasks, taskContext };
}

async function analyzeFrom(page, collected, slot, ctx, { pageStart = 0, taskPageStart = 0 } = {}) {
  const packet = buildSemanticPacket({
    slot, mails: collected.mails,
    page: { ...collected.page, existing_tasks: collected.tasks, task_context: collected.taskContext },
    correlationId: slot.coordination?.correlation_id ?? ctx.correlationId,
  });
  const response = packetResponse(packet, {
    pageStart, taskPageStart, maxBytes: pageBytes(ctx.input), measure: ctx.measure,
  });
  assertWirePacket(response);
  await ctx.record(packet);
  return response;
}

function assertWirePacket(response) {
  const { step: _step, state: _state, ...wire } = response;
  assertSemanticPacket(wire);
}

async function terminalEmpty(page, ctx) {
  return boundedTerminalResponse({ step: 'empty', state: 'empty', run_id: page.run_id,
    report_date: page.report_date, counts: page.counts ?? zeroCounts(), next_action: null }, ctx);
}

async function terminalBlocked(page, ctx) {
  const projected = publicBlockedPage(page);
  const state = projected.state ?? 'blocked';
  const verifiedReport = projected.verification?.scope === 'report' && projected.verification.ok === true;
  const reportFinished = state === 'analysis_ready' && verifiedReport;
  const step = state === 'empty' ? 'empty' : state === 'blocked' ? 'blocked'
    : state === 'reconcile' ? 'reconcile' : state === 'finished' || reportFinished ? 'finished'
      : 'continue';
  const recovery = projected.recovery && typeof projected.recovery === 'object'
    ? { ...projected.recovery, ...(projected.recovery.next_action ? {
      next_action: coordinatedRecovery(projected.recovery.next_action, projected.run_id)
        ?? projected.recovery.next_action,
    } : {}) } : projected.recovery;
  const nextAction = terminalContinuation(projected, projected.run_id, ctx, { batch: Boolean(ctx) });
  const presentation = step === 'finished' || verifiedReport ? requireDailyPresentation(projected.run_id) : null;
  return boundedTerminalResponse({ ...projected,
    ...(Object.hasOwn(projected, 'recovery') ? { recovery } : {}),
    step, state, next_action: nextAction }, ctx,
    { runId: projected.run_id, presentation: presentation ? { markdown: presentation.markdown,
      presentation_version: presentation.presentation_version, filename: presentation.filename } : null });
}

function requireDailyPresentation(runId) {
  const presentation = readDailyPresentation(runId);
  if (!presentation)
    fail('DAILY_REPORT_MISMATCH', 'The sealed daily report could not be rendered for display', {
      reason_code: 'PRESENTATION_UNAVAILABLE', run_id: runId,
    });
  return presentation;
}

async function deliveryTerminal(page, runId, ctx) {
  const step = page.state === 'finished' ? 'finished' : page.state === 'reconcile' ? 'reconcile' : 'continue';
  const presentation = step === 'finished' ? requireDailyPresentation(runId) : null;
  const nextAction = step === 'continue' ? terminalContinuation(page, runId, ctx)
    : step === 'finished'
      ? terminalContinuation(page, runId, ctx, { batch: true, actions: ['reconcile', 'finish'] })
      : terminalContinuation(page, runId, ctx);
  return boundedTerminalResponse({
    ...page,
    step,
    next_action: nextAction,
  }, ctx, {
    presentation: presentation ? { markdown: presentation.markdown,
      presentation_version: presentation.presentation_version, filename: presentation.filename } : null,
    runId,
  });
}

function deliveryHints(source) {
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

async function finishLocal(runId, ctx, base = {}) {
  const data = await ctx.call({ action: 'finish', run_id: runId, mode: 'report_only', max_bytes: COLLECT_BYTES });
  const presentation = requireDailyPresentation(runId);
  const nextAction = terminalContinuation(data, runId, ctx, { batch: true, actions: ['reconcile', 'finish'] });
  return boundedTerminalResponse({ ...base, ...data, step: 'finished', terminal_scope: 'report',
    next_action: nextAction }, ctx, {
    presentation: { markdown: presentation.markdown, presentation_version: presentation.presentation_version,
      filename: presentation.filename },
    runId,
  });
}

async function handleBegin(page, ctx) {
  if (page.state === 'empty') return terminalEmpty(page, ctx);
  if (page.state === 'blocked') return terminalBlocked(page, ctx);
  if (page.state === 'finishing' || page.state === 'reconcile' || page.state === 'finished')
    return deliveryTerminal(page, page.run_id, ctx);
  if (page.state === 'analysis_ready') {
    if (wantsConfiguredDelivery(ctx.input)) {
      const slot = slotFor(page.run_id, ctx, { required: false })
        ?? { run_id: page.run_id, report_date: page.report_date };
      return configuredFinish(ctx.input, ctx, slot);
    }
    return finishLocal(page.run_id, ctx, {
      run_id: page.run_id, report_date: page.report_date, counts: page.counts, ...deliveryHints(page),
    });
  }
  if (page.state !== 'needs_analysis')
    fail('DAILY_WORKFLOW_STATE_INVALID', 'The daily run is in an unexpected state', { state: page.state });
  const collected = await collectHandoff(page, ctx);
  const slot = slotFor(page.run_id, ctx);
  return analyzeFrom(page, collected, slot, ctx);
}

async function startOrResume(input, ctx) {
  ctx.input = input;
  const existing = input.after_run_id ? null : resolveSlot(input, ctx, { required: input.operation === 'resume' });
  ctx.correlationId = input.correlation_id ?? existing?.coordination?.correlation_id ?? ctx.correlationId;
  if (existing && existing.state === 'blocked' && existing.reason_code) {
    const status = await ctx.call({ action: 'status', run_id: existing.run_id, max_bytes: COLLECT_BYTES });
    const retry = sameRunAction(status?.next_action, existing.run_id)
      ?? sameRunAction(status?.recovery?.next_action, existing.run_id);
    if (retry?.action !== 'begin') {
      if (ctx.correlationId) await recordCorrelation(existing.run_id, existing.report_date, ctx.correlationId, ctx);
      return terminalBlocked({ ...publicBlockedPage(existing), ...publicBlockedPage(status) }, ctx);
    }
  }
  const request = {
    action: 'begin',
    max_bytes: COLLECT_BYTES,
    ...(input.after_run_id ? { after_run_id: input.after_run_id } : existing ? { run_id: existing.run_id } : {}),
  };
  const page = await ctx.call(request, { correlationId: ctx.correlationId });
  return handleBegin(page, ctx);
}

async function rebuildPacket(slot, ctx) {
  const page = await ctx.call({ action: 'begin', run_id: slot.run_id, max_bytes: COLLECT_BYTES });
  if (page.state !== 'needs_analysis') return { page, packet: null };
  const collected = await collectHandoff(page, ctx);
  const fresh = slotFor(slot.run_id, ctx) ?? slot;
  const packet = buildSemanticPacket({ slot: fresh, mails: collected.mails,
    page: { ...collected.page, existing_tasks: collected.tasks, task_context: collected.taskContext },
    correlationId: fresh.coordination?.correlation_id ?? ctx.correlationId });
  return { page: collected.page, packet };
}

function packetChangedResponse(packet, ctx, { pageStart = 0, taskPageStart } = {}) {
  return packetResponse(packet, {
    pageStart, taskPageStart,
    maxBytes: pageBytes(ctx.input),
    measure: ctx.measure,
    extra: { packet_changed: true, reason_code: 'PACKET_CHANGED' },
  });
}

/**
 * Current state without preparing or paging anything. A read that arrives after
 * the seal (or after another host finished the run) reports that state instead
 * of reopening the window, so the read stays side-effect free.
 */
async function terminalStatus(slot, ctx) {
  const base = { state: slot.state, run_id: slot.run_id, report_date: slot.report_date,
    ...(slot.counts ? { counts: slot.counts } : {}), ...(slot.reason_code ? { reason_code: slot.reason_code } : {}) };
  if (slot.state === 'empty') return terminalEmpty(base, ctx);
  if (slot.state === 'blocked') {
    const status = await ctx.call({ action: 'status', run_id: slot.run_id, max_bytes: COLLECT_BYTES });
    return terminalBlocked({ ...base, ...status }, ctx);
  }
  const presentation = slot.state === 'analysis_ready' && slot.report_hash
    ? requireDailyPresentation(slot.run_id) : null;
  const presented = presentation ? { presentation: { markdown: presentation.markdown,
    presentation_version: presentation.presentation_version, filename: presentation.filename } } : {};
  if (slot.state === 'analysis_ready' && slot.report_hash) {
    const report = await ctx.call({ action: 'read', run_id: slot.run_id, section: 'report',
      max_bytes: COLLECT_BYTES });
    return boundedTerminalResponse({ ...report, step: 'finished', terminal_scope: 'report',
      verification: { scope: 'report', ok: true }, next_action: coordinateBatchAction(report, ctx) }, ctx, {
      presentation: presented.presentation ?? null, runId: slot.run_id,
    });
  }
  if (['finishing', 'reconcile', 'finished'].includes(slot.state)) {
    const status = await ctx.call({ action: 'status', run_id: slot.run_id, max_bytes: COLLECT_BYTES });
    const verifiedReport = status.verification?.scope === 'report' && status.verification.ok === true;
    const statusPresentation = presentation ?? (slot.state === 'finished' || verifiedReport
      ? requireDailyPresentation(slot.run_id) : null);
    const nextAction = slot.state === 'finished'
      ? terminalContinuation(status, slot.run_id, ctx, { batch: true, actions: ['reconcile', 'finish'] })
      : terminalContinuation(status, slot.run_id, ctx);
    const step = slot.state === 'finished' ? 'finished' : slot.state === 'reconcile' ? 'reconcile' : 'continue';
    return boundedTerminalResponse({ step, ...base,
      ...(slot.delivery?.effects ? { effects: slot.delivery.effects } : {}),
      ...(status?.verification ? { verification: status.verification } : {}),
      ...(status?.report_sync_pending === true ? { report_sync_pending: true } : {}),
      next_action: nextAction }, ctx, {
      presentation: statusPresentation ? { markdown: statusPresentation.markdown,
        presentation_version: statusPresentation.presentation_version, filename: statusPresentation.filename } : null,
      runId: slot.run_id,
    });
  }
  return { step: 'continue', ...base, next_action: continueAction(slot.run_id) };
}

async function readPacketPage(input, ctx) {
  ctx.input = input;
  if (input.knowledge_offset !== undefined) return readKnowledgeReviewPage(input, ctx);
  const slot = resolveSlot(input, ctx);
  if (slot.state !== 'needs_analysis') return terminalStatus(slot, ctx);
  const cached = readCachedPacket(slot);
  if (cached) {
    if (input.packet_id && input.packet_id !== cached.packet_id)
      return packetChangedResponse(cached, ctx, { pageStart: input.page_start ?? 0, taskPageStart: input.task_page_start });
    const response = packetResponse(cached, {
      pageStart: input.page_start ?? 0, taskPageStart: input.task_page_start,
      maxBytes: pageBytes(input), measure: ctx.measure,
    });
    assertWirePacket(response);
    return response;
  }
  const { packet } = await rebuildPacket(slot, ctx);
  if (!packet) return terminalStatus(slotFor(slot.run_id, ctx) ?? slot, ctx);
  if (input.packet_id && input.packet_id !== packet.packet_id)
    return packetChangedResponse(packet, ctx, { pageStart: input.page_start ?? 0, taskPageStart: input.task_page_start });
  const response = packetResponse(packet, {
    pageStart: input.page_start ?? 0, taskPageStart: input.task_page_start,
    maxBytes: pageBytes(input), measure: ctx.measure,
  });
  assertWirePacket(response);
  await ctx.record(packet);
  return response;
}

function evidenceItem(item, result) {
  const text = typeof result.text === 'string' ? result.text : '';
  return {
    mail_index: item.mail_index,
    section: item.section,
    ...(item.attachment_id ? { attachment_id: item.attachment_id } : {}),
    offset: Number.isSafeInteger(result.offset) ? result.offset : item.offset,
    start_offset: Number.isSafeInteger(result.start_offset) ? result.start_offset : null,
    end_offset: Number.isSafeInteger(result.end_offset) ? result.end_offset : null,
    total_chars: Number.isSafeInteger(result.total_chars) ? result.total_chars : null,
    next_offset: Number.isSafeInteger(result.next_offset) ? result.next_offset : null,
    truncated: result.truncated === true,
    availability: typeof result.availability === 'string' ? result.availability : 'ready',
    ...(result.evidence_ref ? { evidence_ref: result.evidence_ref } : {}),
    ...(result.source_scope ? { source_scope: result.source_scope } : {}),
    ...(item.reason ? { reason: item.reason } : {}),
    text,
  };
}

async function evidenceStep(input, ctx, slot) {
  if (!input.packet_id)
    fail('INVALID_ARGUMENT', 'packet_id is required for evidence_request steps', { reason_code: 'PACKET_ID_REQUIRED' });
  let packet = readCachedPacket(slot);
  if (!packet) {
    const rebuilt = await rebuildPacket(slot, ctx);
    if (!rebuilt.packet) return handleBegin(rebuilt.page, ctx);
    packet = rebuilt.packet;
    await ctx.record(packet);
  }
  if (input.packet_id !== packet.packet_id) return packetChangedResponse(packet, ctx);
  const freshSlot = slotFor(slot.run_id, ctx) ?? slot;
  const { rounds_used } = evidenceRoundState(freshSlot);
  const items = validateEvidenceRequest(input.evidence_request, { packet, roundsUsed: rounds_used,
    nextAction: stepAction(packet.run_id, packet.packet_id) });
  const budget = Math.min(COORDINATE_LIMITS.evidenceResponseBytes, pageBytes(ctx.input));
  const evidence = [];
  let partial = false;
  const buildResponse = (rows, rounds, left, isPartial) => ({
    step: 'analyze',
    state: 'needs_analysis',
    run_id: packet.run_id,
    report_date: packet.report_date,
    cursor: packet.cursor,
    counts: packet.counts,
    packet_id: packet.packet_id,
    ...(packet.correlation_id ? { correlation_id: packet.correlation_id } : {}),
    evidence: rows,
    evidence_rounds_used: rounds,
    evidence_rounds_left: left,
    partial: isPartial,
    next_action: stepAction(packet.run_id, packet.packet_id),
  });
  const budgetFailure = message => fail('OUTPUT_BUDGET_TOO_SMALL', message, {
    run_id: packet.run_id,
    packet_id: packet.packet_id,
    max_bytes_limit: COORDINATE_LIMITS.maxPacketBytes,
    next_action: retryStepAction(packet.run_id, packet.packet_id, budget),
  });
  let usedBytes = ctx.measure(buildResponse([], rounds_used + 1, Math.max(0, COORDINATE_LIMITS.evidenceRounds - rounds_used - 1), true));
  if (usedBytes > budget) budgetFailure('Byte budget cannot hold the evidence response envelope');
  for (const originalItem of items) {
    let item = originalItem;
    const remaining = budget - usedBytes;
    const overheadFor = candidate => Buffer.byteLength(JSON.stringify({
      mail_index: candidate.mail_index,
      section: candidate.section,
      ...(candidate.attachment_id ? { attachment_id: candidate.attachment_id } : {}),
      ...(candidate.reason ? { reason: candidate.reason } : {}),
    }));
    let itemOverhead = overheadFor(item);
    let available = remaining - ENVELOPE_SAFETY_BYTES - itemOverhead;
    // Check remaining byte budget BEFORE calling `read` so we never write a
    // signed read_receipt to disk for an item that will be dropped from output.
    if (available < MIN_ITEM_BUDGET_BYTES && evidence.length === 0 && item.reason) {
      partial = true;
      const { reason: _reason, ...withoutReason } = item;
      item = withoutReason;
      itemOverhead = overheadFor(item);
      available = remaining - ENVELOPE_SAFETY_BYTES - itemOverhead;
    }
    if (available < MIN_ITEM_BUDGET_BYTES) {
      if (evidence.length > 0) { partial = true; break; }
      budgetFailure('Byte budget cannot hold one evidence item');
    }
    // Never give the inner read a budget larger than the outer response can
    // keep, otherwise a successful read leaves a signed receipt for a row
    // that `trimToFit` later drops.
    const itemBudget = Math.min(COORDINATE_LIMITS.evidenceResponseBytes, available);
    let record;
    try {
      const result = await ctx.call({
        action: 'read',
        run_id: packet.run_id,
        section: item.section,
        mail_index: item.mail_index,
        offset: item.offset,
        max_chars: item.max_chars,
        ...(item.section === 'attachment' ? { attachment_id: item.attachment_id, ...(item.local_parse ? { local_parse: true } : {}) } : {}),
        max_bytes: itemBudget,
      });
      record = evidenceItem(item, result);
    } catch (error) {
      if (!error?.code) throw error;
      if (error.code === 'OUTPUT_BUDGET_TOO_SMALL') {
        if (evidence.length === 0) budgetFailure('Byte budget cannot hold one evidence item');
        partial = true;
        break;
      }
      record = { mail_index: item.mail_index, section: item.section,
        ...(item.attachment_id ? { attachment_id: item.attachment_id } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
        unavailable: { code: error.code, ...(error.details?.reason_code ? { reason_code: error.details.reason_code } : {}) } };
    }
    evidence.push(record);
    usedBytes = ctx.measure(buildResponse(evidence, rounds_used + 1, Math.max(0, COORDINATE_LIMITS.evidenceRounds - rounds_used - 1), true));
    if (usedBytes >= budget - ENVELOPE_SAFETY_BYTES) {
      if (evidence.length < items.length) partial = true;
      break;
    }
  }
  const fitsRows = (rows, used, isPartial) => ctx.measure(buildResponse(
    rows, used, Math.max(0, COORDINATE_LIMITS.evidenceRounds - used), isPartial,
  )) <= budget;
  const trimToFit = used => {
    while (evidence.length && !fitsRows(evidence, used, partial)) {
      if (!partial) { partial = true; continue; }
      const withReason = evidence.findIndex(row => row.reason !== undefined);
      if (withReason !== -1) {
        const { reason: _reason, ...withoutReason } = evidence[withReason];
        evidence[withReason] = withoutReason;
        continue;
      }
      evidence.pop();
    }
    return evidence.length > 0 && fitsRows(evidence, used, partial);
  };
  if (!trimToFit(rounds_used + 1)) budgetFailure('Byte budget cannot hold the evidence response');
  const rounds = await bumpEvidenceRounds(packet.run_id, ctx);
  const left = Math.max(0, COORDINATE_LIMITS.evidenceRounds - rounds);
  if (!trimToFit(rounds)) budgetFailure('Byte budget cannot hold the evidence response');
  return buildResponse(evidence, rounds, left, partial);
}

function wantsConfiguredDelivery(input) {
  return Array.isArray(input.approved_components) && input.approved_components.length > 0
    && typeof input.delivery_authorization_hash === 'string' && input.delivery_authorization_hash.length > 0;
}

/**
 * Mandatory shard parts are reads the plan requires before any seal. They are
 * program-driven and batched: one step call collects up to a round of them
 * within the caller's byte budget without emitting phantom read receipts.
 * When a tight byte budget truncates a mandatory part mid-chunk, the unread
 * tail is preserved at the cursor so the next batch continues from next_offset.
 */
async function mandatoryReadBatch(packet, coordination, ctx) {
  const reads = Array.isArray(coordination?.required_reads) ? coordination.required_reads : [];
  const cursor = Number.isSafeInteger(coordination?.required_cursor) ? coordination.required_cursor : 0;
  if (!reads.length || cursor >= reads.length) return null;
  const budget = Math.min(COORDINATE_LIMITS.evidenceResponseBytes, pageBytes(ctx.input));
  const evidence = [];
  let nextCursor = cursor;
  let nextOffset = Number.isSafeInteger(coordination?.required_offset) ? coordination.required_offset : null;
  const buildResponse = (rows, remainingCount) => ({
    step: 'analyze', state: 'needs_analysis', run_id: packet.run_id, report_date: packet.report_date,
    counts: packet.counts ?? null, packet_id: packet.packet_id,
    evidence: rows, evidence_required_remaining: Math.max(0, remainingCount),
    next_action: stepAction(packet.run_id, packet.packet_id), retry_with: stepAction(packet.run_id, packet.packet_id),
  });
  const budgetFailure = message => fail('OUTPUT_BUDGET_TOO_SMALL', message, {
    run_id: packet.run_id, packet_id: packet.packet_id,
    next_action: retryStepAction(packet.run_id, packet.packet_id, budget),
  });
  let usedBytes = ctx.measure(buildResponse([], reads.length - cursor));
  if (usedBytes > budget) budgetFailure('Byte budget cannot hold the mandatory evidence response');
  while (nextCursor < reads.length && evidence.length < COORDINATE_LIMITS.evidenceItemsPerRound) {
    const baseItem = reads[nextCursor];
    const targetEnd = baseItem.offset + baseItem.max_chars;
    const effectiveOffset = Number.isSafeInteger(nextOffset) && nextOffset > baseItem.offset && nextOffset < targetEnd
      ? nextOffset : baseItem.offset;
    const item = {
      mail_index: baseItem.mail_index,
      offset: effectiveOffset,
      max_chars: targetEnd - effectiveOffset,
    };
    const remaining = budget - usedBytes;
    if (evidence.length > 0 && remaining < MIN_ITEM_BUDGET_BYTES) break;
    const itemBudget = remaining - ENVELOPE_SAFETY_BYTES;
    if (itemBudget < 512) {
      if (evidence.length > 0) break;
      budgetFailure('Byte budget cannot hold the mandatory evidence response');
    }
    let read;
    try {
      read = await ctx.call({ action: 'read', run_id: packet.run_id, section: 'body',
        mail_index: item.mail_index, offset: item.offset, max_chars: item.max_chars, max_bytes: itemBudget });
    } catch (error) {
      if (error?.code === 'OUTPUT_BUDGET_TOO_SMALL') {
        if (evidence.length > 0) break;
        budgetFailure('Byte budget cannot hold the mandatory evidence response');
      }
      throw error;
    }
    evidence.push({ ...evidenceItem({ ...item, section: 'body' }, read), reason_code: 'SHARD_EVIDENCE_INCOMPLETE' });
    if (read.truncated === true && Number.isSafeInteger(read.next_offset)
      && read.next_offset > item.offset && read.next_offset < targetEnd) {
      nextOffset = read.next_offset;
    } else {
      nextCursor += 1;
      nextOffset = null;
    }
    usedBytes = ctx.measure(buildResponse(evidence, reads.length - nextCursor));
    if (usedBytes >= budget - ENVELOPE_SAFETY_BYTES) break;
  }
  const response = buildResponse(evidence, reads.length - nextCursor);
  if (ctx.measure(response) > budget)
    budgetFailure('Byte budget cannot hold the mandatory evidence response');
  await advanceRequiredReads(packet.run_id, nextCursor, ctx, { offset: nextOffset });
  return response;
}

function knowledgeSnapshotId(serialized) {
  return `dks_${createHash('sha256').update(serialized).digest('hex').slice(0, 32)}`;
}

function knowledgeReviewRestartAction(runId, limit) {
  return { action: 'coordinate', args: {
    operation: 'read', run_id: runId, knowledge_offset: 0, max_bytes: limit,
  } };
}

function knowledgeSnapshotChanged(runId, limit, expectedSnapshotId, actualSnapshotId) {
  fail('KNOWLEDGE_SNAPSHOT_CHANGED', 'The knowledge review changed while it was being paged', {
    reason_code: 'KNOWLEDGE_SNAPSHOT_CHANGED',
    run_id: runId,
    ...(expectedSnapshotId ? { expected_snapshot_id: expectedSnapshotId } : {}),
    ...(actualSnapshotId ? { actual_snapshot_id: actualSnapshotId } : {}),
    next_action: knowledgeReviewRestartAction(runId, limit),
  });
}

function knowledgeReviewPage(runId, snapshotId, chars, start, end, nextAction, limit) {
  const final = end === chars.length;
  return {
    step: 'knowledge_review',
    state: 'analysis_ready',
    run_id: runId,
    knowledge_snapshot_id: snapshotId,
    knowledge_fragmented: true,
    knowledge_fragment: {
      encoding: 'json',
      fragment: chars.slice(start, end).join(''),
      start_offset: start,
      end_offset: end,
      final,
    },
    next_action: final ? nextAction : {
      action: 'coordinate',
      args: {
        operation: 'read', run_id: runId, knowledge_offset: end,
        knowledge_snapshot_id: snapshotId, max_bytes: limit,
      },
    },
  };
}

function renderKnowledgeReview(payload, serialized, ctx, {
  offset = 0, snapshotId = knowledgeSnapshotId(serialized), expectedSnapshotId = null,
} = {}) {
  const limit = pageBytes(ctx.input);
  if (expectedSnapshotId && expectedSnapshotId !== snapshotId)
    knowledgeSnapshotChanged(payload.run_id, limit, expectedSnapshotId, snapshotId);
  if (offset === 0 && ctx.measure(payload) <= limit) return payload;
  const chars = Array.from(serialized);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= chars.length)
    fail('INVALID_ARGUMENT', 'knowledge_offset is outside this knowledge review', {
      reason_code: 'KNOWLEDGE_REVIEW_OFFSET_INVALID',
      next_action: knowledgeReviewRestartAction(payload.run_id, limit),
    });
  const page = end => knowledgeReviewPage(
    payload.run_id, snapshotId, chars, offset, end, payload.next_action, limit,
  );
  const remaining = page(chars.length);
  if (ctx.measure(remaining) <= limit) return remaining;
  let lo = 1;
  let hi = chars.length - offset - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (ctx.measure(page(offset + mid)) <= limit) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best === 0)
    fail('OUTPUT_BUDGET_TOO_SMALL', 'Byte budget cannot hold one knowledge review fragment', {
      run_id: payload.run_id, max_bytes_limit: COORDINATE_LIMITS.maxPacketBytes,
      ...(limit < COORDINATE_LIMITS.maxPacketBytes ? {
        next_action: { action: 'coordinate', args: {
          operation: 'read', run_id: payload.run_id, knowledge_offset: offset,
          knowledge_snapshot_id: snapshotId,
          max_bytes: Math.min(COORDINATE_LIMITS.maxPacketBytes,
            Math.max(limit * 2, COORDINATE_LIMITS.defaultPacketBytes)),
        } },
      } : {}),
    });
  return page(offset + best);
}

async function knowledgeReview(data, ctx, slot, packetId, {
  offset = 0, expectedSnapshotId = null,
} = {}) {
  const limit = pageBytes(ctx.input);
  // Read live candidates on every page. The first page therefore reflects
  // current knowledge, while later pages compare the live snapshot with the
  // snapshot id they carried and fail closed when it changed.
  const required = data.knowledge_decisions_required ?? [];
  const candidates = [];
  for (const proposalId of required.slice(0, 3)) {
    try {
      const read = await ctx.call({ action: 'read', run_id: slot.run_id, section: 'knowledge', proposal_id: proposalId });
      candidates.push({ proposal_id: proposalId, candidate: read.candidate ?? null, dedup: read.dedup ?? null });
    } catch (error) {
      if (!error?.code) throw error;
      candidates.push({ proposal_id: proposalId, unavailable: { code: error.code } });
    }
  }
  const payload = { step: 'knowledge_review', state: 'analysis_ready', run_id: slot.run_id, report_date: slot.report_date,
    analysis_hash: data.analysis_hash, knowledge_screening: data.knowledge_screening ?? [],
    knowledge_decisions_required: required, candidates,
    allowed_delivery: data.allowed_delivery ?? [], delivery_targets: data.delivery_targets ?? {},
    delivery_authorization_hash: data.delivery_authorization_hash, next_action: stepAction(slot.run_id, packetId) };
  const serialized = JSON.stringify(payload);
  const snapshotId = knowledgeSnapshotId(serialized);
  return renderKnowledgeReview(payload, serialized, ctx, { offset, snapshotId, expectedSnapshotId });
}

async function readKnowledgeReviewPage(input, ctx) {
  ctx.input = input;
  const slot = resolveSlot(input, ctx);
  if (slot.state !== 'analysis_ready') return terminalStatus(slot, ctx);
  const ready = await ctx.call({ action: 'status', run_id: slot.run_id, max_bytes: COLLECT_BYTES });
  const fresh = slotFor(slot.run_id, ctx, { required: false }) ?? slot;
  if (ready.state !== 'analysis_ready') return terminalStatus(fresh, ctx);
  return knowledgeReview(ready, ctx, fresh, fresh.coordination?.packet_id ?? null,
    { offset: input.knowledge_offset, expectedSnapshotId: input.knowledge_snapshot_id ?? null });
}

async function configuredFinish(input, ctx, slot) {
  if (input.knowledge_decisions !== undefined && slot.delivery?.decision_hash
    && contentDigest(input.knowledge_decisions) !== slot.delivery.decision_hash)
    fail('IDEMPOTENCY_CONFLICT', 'Delivery is already bound to different knowledge decisions', {
      run_id: slot.run_id, next_action: continueAction(slot.run_id),
    });
  let data;
  try {
    data = await ctx.call({ action: 'finish', run_id: slot.run_id, mode: 'configured_delivery',
      approved_components: input.approved_components, delivery_authorization_hash: input.delivery_authorization_hash,
      knowledge_decisions: input.knowledge_decisions ?? [], max_bytes: COLLECT_BYTES });
  } catch (error) {
    if (error?.code === 'DAILY_KNOWLEDGE_DECISIONS_REQUIRED' && input.knowledge_decisions === undefined) {
      const ready = await ctx.call({ action: 'begin', run_id: slot.run_id, max_bytes: COLLECT_BYTES });
      const freshSlot = slotFor(slot.run_id, ctx, { required: false }) ?? slot;
      const packetId = input.packet_id ?? freshSlot.coordination?.packet_id ?? null;
      return knowledgeReview(ready, ctx, freshSlot, packetId);
    }
    throw error;
  }
  const step = data.state === 'finished' ? 'finished' : data.state === 'blocked' ? 'blocked'
    : data.state === 'reconcile' ? 'reconcile' : 'continue';
  const verifiedReport = data.verification?.scope === 'report' && data.verification.ok === true;
  const presentation = step === 'finished' || verifiedReport ? requireDailyPresentation(slot.run_id) : null;
  const nextAction = step === 'continue' ? terminalContinuation(data, slot.run_id, ctx)
    : step === 'finished' || step === 'blocked'
      ? terminalContinuation(data, slot.run_id, ctx, { batch: true, actions: ['reconcile', 'finish'] })
      : terminalContinuation(data, slot.run_id, ctx);
  return boundedTerminalResponse({
    ...data,
    step,
    next_action: nextAction,
  }, ctx, {
    presentation: presentation ? { markdown: presentation.markdown,
      presentation_version: presentation.presentation_version, filename: presentation.filename } : null,
    runId: slot.run_id,
  });
}

function remapSubmitValidationError(error, packet) {
  if (!error?.details || (error.code !== 'INVALID_ARGUMENT' && error.code !== 'CONTRACT_VALIDATION_FAILED'
    && !error.code?.startsWith('ANALYSIS_'))) return error;
  const issues = Array.isArray(error.details.validation_issues)
    ? error.details.validation_issues.map(item => ({
      ...item,
      ...(typeof item.path === 'string' && item.path.startsWith('/analysis')
        ? { path: item.path.replace(/^\/analysis(?=\/|$)/, '/decision') } : {}),
    }))
    : undefined;
  error.details = {
    ...error.details,
    ...(issues ? { validation_issues: issues } : {}),
    ...(error.details.next_action?.action === 'submit'
      ? { next_action: stepAction(packet.run_id, packet.packet_id) } : {}),
  };
  return error;
}

function assertDecisionReplay(slot, input) {
  if (!slot.request_hash) return;
  const replayPacket = readCachedPacket(slot, { ignoreState: true })
    ?? packetFromCoordination(slot, { ignoreState: true });
  if (!replayPacket)
    fail('IDEMPOTENCY_CONFLICT', 'This run has already sealed a decision', {
      run_id: slot.run_id, next_action: continueAction(slot.run_id),
    });
  const normalized = normalizeDecision(input.decision, {
    packet: replayPacket,
    nextAction: stepAction(slot.run_id, replayPacket.packet_id),
  });
  if (contentDigest(normalized) !== slot.request_hash)
    fail('IDEMPOTENCY_CONFLICT', 'This run has already sealed a different decision', {
      run_id: slot.run_id, next_action: continueAction(slot.run_id),
    });
}

async function decisionStep(input, ctx, slot) {
  if (!input.packet_id)
    fail('INVALID_ARGUMENT', 'packet_id is required for decision steps', { reason_code: 'PACKET_ID_REQUIRED' });
  if (slot.state === 'analysis_ready') {
    assertDecisionReplay(slot, input);
    if (wantsConfiguredDelivery(input)) return configuredFinish(input, ctx, slot);
    const ready = await ctx.call({ action: 'begin', run_id: slot.run_id, max_bytes: COLLECT_BYTES });
    return finishLocal(slot.run_id, ctx, {
      run_id: slot.run_id, report_date: slot.report_date, replayed: true, ...deliveryHints(ready),
    });
  }
  if (['finishing', 'reconcile', 'finished'].includes(slot.state)) {
    assertDecisionReplay(slot, input);
    return startOrResume({ ...input, operation: 'resume', correlation_id: undefined }, ctx);
  }
  if (slot.state === 'blocked') {
    const status = await ctx.call({ action: 'status', run_id: slot.run_id, max_bytes: COLLECT_BYTES });
    return terminalBlocked({ ...publicBlockedPage(slot), ...publicBlockedPage(status) }, ctx);
  }
  if (slot.state !== 'needs_analysis')
    fail('DAILY_ALREADY_ANALYZED', 'Evidence collection is sealed for this run', { next_action: continueAction(slot.run_id) });
  let packet = packetFromCoordination(slot, { requirePacketId: input.packet_id });
  let coordination = slot.coordination;
  if (!packet) {
    const rebuilt = await rebuildPacket(slot, ctx);
    if (!rebuilt.packet) return handleBegin(rebuilt.page, ctx);
    packet = rebuilt.packet;
    if (input.packet_id !== packet.packet_id) return packetChangedResponse(packet, ctx);
    await ctx.record(packet);
    coordination = slotFor(slot.run_id, ctx)?.coordination ?? coordination;
  }
  const analysis = normalizeDecision(input.decision, { packet,
    nextAction: stepAction(packet.run_id, packet.packet_id) });
  const required = await mandatoryReadBatch(packet, coordination, ctx);
  if (required) return required;
  let submitted;
  try {
    submitted = await ctx.call({ action: 'submit', run_id: slot.run_id, analysis, max_bytes: COLLECT_BYTES });
  } catch (error) {
    if (error?.details?.reason_code === 'SHARD_EVIDENCE_INCOMPLETE' && error.details.next_action?.action === 'read')
      return { step: 'analyze', state: 'needs_analysis', run_id: packet.run_id, report_date: packet.report_date,
        counts: packet.counts, packet_id: packet.packet_id,
        evidence_required: [{ ...error.details.next_action.args, reason_code: 'SHARD_EVIDENCE_INCOMPLETE' }],
        next_action: error.details.next_action, retry_with: stepAction(packet.run_id, packet.packet_id) };
    throw remapSubmitValidationError(error, packet);
  }
  const knowledgeRequired = submitted.knowledge_decisions_required ?? [];
  if (knowledgeRequired.length && wantsConfiguredDelivery(input))
    return knowledgeReview(submitted, ctx, slotFor(slot.run_id, ctx) ?? slot, packet.packet_id);
  if (wantsConfiguredDelivery(input)) return configuredFinish(input, ctx, slotFor(slot.run_id, ctx) ?? slot);
  return finishLocal(slot.run_id, ctx, {
    run_id: slot.run_id, report_date: slot.report_date, counts: submitted.counts, ...deliveryHints(submitted),
  });
}

async function step(input, ctx) {
  ctx.input = input;
  const resolved = resolveSlot(input, ctx);
  return withDailyWorkflowStepGate(async () => {
    const slot = slotFor(resolved.run_id, ctx);
    const requested = ['evidence_request', 'decision', 'knowledge_decisions'].filter(key => input[key] !== undefined);
    if (requested.length !== 1)
      fail('INVALID_ARGUMENT', 'A step carries exactly one of evidence_request, decision or knowledge_decisions',
        { reason_code: 'STEP_PAYLOAD_INVALID', provided: requested });
    if (input.packet_id && !isValidPacketId(input.packet_id))
      fail('INVALID_ARGUMENT', 'Invalid packet id', { reason_code: 'PACKET_ID_INVALID' });
    if (input.evidence_request !== undefined) {
      if (SETTLED_STATES.has(slot.state) || slot.state === 'blocked')
        fail('DAILY_ALREADY_ANALYZED', 'Evidence collection is sealed for this run', { next_action: continueAction(slot.run_id) });
      return evidenceStep(input, ctx, slot);
    }
    if (input.knowledge_decisions !== undefined) {
      if (!wantsConfiguredDelivery(input))
        fail('INVALID_ARGUMENT', 'Knowledge decisions require an approved delivery', { reason_code: 'DELIVERY_NOT_AUTHORIZED' });
      return configuredFinish(input, ctx, slot);
    }
    return decisionStep(input, ctx, slot);
  });
}

/**
 * Service entry: one call per host turn. `measure` must measure the exact
 * envelope the caller returns so paging counts what the host receives.
 */
export async function coordinateDailyWorkflow(input, { measure = defaultMeasure, observe = () => {}, now = new Date() } = {}) {
  const operation = input.operation;
  const ctx = {
    account: config.credentials.account ?? '', today: cstDateStr(now), measure, observe, now, input,
    correlationId: ['start', 'resume'].includes(operation) ? input.correlation_id ?? null : null,
    call: (request, internal = {}) => runDailyWorkflow(request, {
      measure, observe, now, ...(internal.correlationId ? { correlationId: internal.correlationId } : {}),
    }),
    record: packet => recordCoordination(packet, ctx),
  };
  if (operation === 'start' || operation === 'resume') return startOrResume(input, ctx);
  if (operation === 'read') return readPacketPage(input, ctx);
  if (operation === 'step') return step(input, ctx);
  fail('INVALID_ARGUMENT', 'Unknown coordinate operation', { reason_code: 'COORDINATE_OPERATION_INVALID', operation });
  return null;
}
