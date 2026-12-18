import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from '../artifacts/builders.js';
import { createDatabase } from '../db/driver.js';
import { paths } from '../paths.js';
import { cstDateStr } from '../util.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const RUN = /^daily-wf-(\d{4}-\d{2}-\d{2})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const RUN_PREFIX = 'daily-wf-';
const CORRELATION_PATTERN = /^dc_[A-Za-z0-9_-]{8,64}$/;
const MAX_CORRELATION_ALIASES = 15;
const phases = new Set(['starting', 'empty', 'needs_analysis', 'analysis_ready', 'finishing', 'finished', 'reconcile', 'blocked']);

export function dailyWorkflowError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details });
}

export function readOptionalDailyJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function dailyWorkflowRoot(runtime = paths) {
  return join(runtime.data, 'daily-workflow');
}

function slotPath(date, runtime, batchId) {
  if (typeof date !== 'string' || !DATE.test(date) || (batchId !== undefined && workflowDateFromRun(batchId) !== date))
    throw dailyWorkflowError('INVALID_ARGUMENT', 'Invalid daily slot identity');
  return join(dailyWorkflowRoot(runtime), 'dates', `${batchId === undefined ? date : batchId.slice(RUN_PREFIX.length)}.json`);
}

function accountHash(account) {
  return createHash('sha256').update(String(account ?? '').trim().toLowerCase()).digest('hex');
}

function validateSlot(slot, date, account, batchId) {
  if (slot.version !== 1 || slot.report_date !== date || RUN.exec(slot.run_id)?.[1] !== date
    || !phases.has(slot.state) || !/^[0-9a-f]{64}$/.test(slot.account_hash) || !slot.previews
    || typeof slot.previews !== 'object' || Array.isArray(slot.previews)
    || (batchId === undefined ? slot.after_run_id !== undefined
      : slot.run_id !== batchId || slot.after_run_id === batchId || workflowDateFromRun(slot.after_run_id) !== date)
    || (slot.next_batch_run_id !== undefined
      && (slot.next_batch_run_id === slot.run_id || workflowDateFromRun(slot.next_batch_run_id) !== date))
    || (slot.catchup_end_index !== undefined && (!Number.isSafeInteger(slot.catchup_end_index) || slot.catchup_end_index < 0)))
    throw dailyWorkflowError('DAILY_WORKFLOW_STATE_INVALID', 'Daily workflow state could not be verified');
  if (account !== undefined && slot.account_hash !== accountHash(account))
    throw dailyWorkflowError('DAILY_WORKFLOW_ACCOUNT_CHANGED', 'This report date belongs to a different local account');
  return slot;
}

export function readDailyWorkflowSlot(date, { runtime = paths, account, runId } = {}) {
  if (runId !== undefined) {
    const batch = readOptionalDailyJson(slotPath(date, runtime, runId));
    if (batch !== null) return validateSlot(batch, date, account, runId);
  }
  const primary = readOptionalDailyJson(slotPath(date, runtime));
  if (primary === null || (runId !== undefined && primary.run_id !== runId)) return null;
  return validateSlot(primary, date, account);
}

export function* priorDailyWorkflowSlots(before, { account, runtime = paths }) {
  let files;
  try { files = readdirSync(join(dailyWorkflowRoot(runtime), 'dates')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const ours = accountHash(account);
  for (const file of files.sort().reverse()) {
    if (!file.endsWith('.json')) continue;
    const name = file.slice(0, -5);
    const runId = DATE.test(name) ? undefined : `${RUN_PREFIX}${name}`;
    const date = runId === undefined ? name : workflowDateFromRun(runId);
    if (date === null || date >= before) continue;
    let slot;
    try { slot = readDailyWorkflowSlot(date, { runtime, runId }); }
    catch (error) {
      // An explicit run lookup still diagnoses its damaged slot.
      if (!(error instanceof SyntaxError) && error.code !== 'DAILY_WORKFLOW_STATE_INVALID') throw error;
      continue;
    }
    if (slot?.account_hash === ours) yield slot;
  }
}

export function saveDailyWorkflowSlot(slot, runtime = paths) {
  return atomicWriteJson(slotPath(slot.report_date, runtime, slot.after_run_id ? slot.run_id : undefined), slot);
}

export function correlationIdsFor(coordination) {
  const ids = [];
  if (CORRELATION_PATTERN.test(coordination?.correlation_id ?? '')) ids.push(coordination.correlation_id);
  for (const id of Array.isArray(coordination?.correlation_ids) ? coordination.correlation_ids : []) {
    if (CORRELATION_PATTERN.test(id ?? '') && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function scanDailyWorkflowSlots({ account, runtime = paths } = {}) {
  const root = join(dailyWorkflowRoot(runtime), 'dates');
  let files;
  try { files = readdirSync(root); } catch { return []; }
  const slots = [];
  for (const file of files.sort().reverse()) {
    if (!file.endsWith('.json')) continue;
    const name = file.slice(0, -5);
    const runId = /^\d{4}-\d{2}-\d{2}$/.test(name) ? undefined : `${RUN_PREFIX}${name}`;
    const date = runId ? workflowDateFromRun(runId) : name;
    if (!date) continue;
    try {
      const slot = readDailyWorkflowSlot(date, { runtime, account, ...(runId ? { runId } : {}) });
      if (slot) slots.push(slot);
    } catch { /* A damaged slot is diagnosed by an explicit run lookup, not by a scan. */ }
  }
  return slots;
}

export function matchingDailyWorkflowCorrelationSlots(correlationId, {
  account, runtime = paths, excludeRunId = null,
} = {}) {
  if (!CORRELATION_PATTERN.test(correlationId ?? '')) return [];
  return scanDailyWorkflowSlots({ account, runtime }).filter(slot =>
    slot.run_id !== excludeRunId && correlationIdsFor(slot.coordination).includes(correlationId));
}

export function assertDailyWorkflowCorrelationAvailable(correlationId, {
  account, runtime = paths, targetRunId = null,
} = {}) {
  if (!CORRELATION_PATTERN.test(correlationId ?? '')) return;
  const conflict = matchingDailyWorkflowCorrelationSlots(correlationId, {
    account, runtime, excludeRunId: targetRunId,
  })[0];
  if (conflict) {
    throw dailyWorkflowError('IDEMPOTENCY_CONFLICT', 'This host correlation id is already bound to another daily run', {
      reason_code: 'CORRELATION_ID_CONFLICT',
      existing_run_id: conflict.run_id,
    });
  }
}

export function mergeDailyWorkflowCorrelation(existing, ...incoming) {
  const ids = correlationIdsFor(existing);
  for (const id of incoming) {
    if (CORRELATION_PATTERN.test(id ?? '') && !ids.includes(id)) ids.push(id);
  }
  if (!ids.length) return { primary: null, aliases: [] };
  const primary = CORRELATION_PATTERN.test(existing?.correlation_id ?? '') ? existing.correlation_id : ids[0];
  return { primary, aliases: ids.filter(id => id !== primary).slice(-MAX_CORRELATION_ALIASES) };
}

export function bindDailyWorkflowCorrelation(slot, correlationId, now = null) {
  if (!slot || !CORRELATION_PATTERN.test(correlationId ?? '')) return false;
  const existing = slot.coordination && typeof slot.coordination === 'object' ? slot.coordination : {};
  const merged = mergeDailyWorkflowCorrelation(existing, correlationId);
  if (!merged.primary) return false;
  const beforeAliases = correlationIdsFor(existing).filter(id => id !== merged.primary);
  if (existing.correlation_id === merged.primary
    && beforeAliases.length === merged.aliases.length
    && beforeAliases.every((id, index) => id === merged.aliases[index])) return false;
  const next = { ...existing, correlation_id: merged.primary };
  if (now) next.updated_at = new Date(now).toISOString();
  if (merged.aliases.length) next.correlation_ids = merged.aliases;
  else delete next.correlation_ids;
  slot.coordination = next;
  return true;
}

function newDailySlot(date, account, runId = `${RUN_PREFIX}${date}-${randomUUID()}`) {
  return { version: 1, report_date: date, run_id: runId, account_hash: accountHash(account), state: 'starting', previews: {} };
}

export function reserveDailyWorkflowSlot(date, account, runtime = paths, { correlationId = null } = {}) {
  const slot = newDailySlot(date, account);
  bindDailyWorkflowCorrelation(slot, correlationId);
  saveDailyWorkflowSlot(slot, runtime);
  return slot;
}

export function reserveDailyWorkflowBatch(previous, account, cutoff, runtime = paths, { correlationId = null } = {}) {
  const slot = newDailySlot(previous.report_date, account, previous.next_batch_run_id);
  bindDailyWorkflowCorrelation(slot, correlationId);
  // Persist the link first. A retry after either write uses the same child identity and cutoff.
  previous.next_batch_run_id = slot.run_id;
  previous.catchup_end_index = cutoff;
  saveDailyWorkflowSlot(previous, runtime);
  Object.assign(slot, { after_run_id: previous.run_id, catchup_end_index: cutoff });
  saveDailyWorkflowSlot(slot, runtime);
  return slot;
}

export function workflowDateFromRun(runId) {
  return RUN.exec(runId ?? '')?.[1] ?? null;
}

export function legacyDailyRunId(date) {
  return `daily-legacy-${date}-${randomUUID()}`;
}

export function legacyDailyDateFromRun(runId) {
  return /^daily-legacy-(\d{4}-\d{2}-\d{2})-/.exec(runId ?? '')?.[1] ?? null;
}

export function dailyWorkflowRunPaths(runId, runtime = paths) {
  if (!workflowDateFromRun(runId)) throw dailyWorkflowError('INVALID_ARGUMENT', 'Invalid daily workflow run_id');
  const folder = join(dailyWorkflowRoot(runtime), 'runs', runId);
  return {
    ...runtime, folder,
    agentBrief: join(folder, 'briefing.json'),
    analysisInput: join(folder, 'input.json'),
    analysisScaffold: join(folder, 'scaffold.json'),
    analysisContext: join(folder, 'context.json'),
    analysisContextPages: join(folder, 'context-pages.json'),
    analysisEvidence: join(folder, 'evidence.json'),
    agentAnalysis: join(folder, 'analysis.json'),
    artifactManifest: join(folder, 'manifest.json'),
    obsidianOut: join(folder, 'markdown'),
    feishuCard: join(folder, 'feishu-card.json'),
    actionItems: join(folder, 'action-items.json'),
    deployState: join(folder, 'deploy-state.json'),
    report: join(folder, 'report.json'),
    reportV2: join(folder, 'report-v2.json'),
  };
}

// Lock-only SQLite files coordinate CLI processes across platforms. The OS
// releases the lock on exit, including a crash. Mailbox and atomic run files
// retain the business state.
async function withGateLock(file, work) {
  closeSync(openSync(file, 'a', 0o600));
  const gate = createDatabase(file, { timeout: 5000 });
  try {
    try { gate.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if ((error.errcode & 255) === 5 || /locked/i.test(error.message))
        throw dailyWorkflowError('IDEMPOTENCY_IN_PROGRESS', 'A daily workflow operation is already running');
      throw error;
    }
    return await work();
  } finally { gate.close(); }
}

function ensureGateRoot(runtime) {
  const root = dailyWorkflowRoot(runtime);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

export async function withDailyWorkflowGate(work, runtime = paths) {
  return withGateLock(join(ensureGateRoot(runtime), 'gate.db'), work);
}

// Serialize coordinated `step` requests independently from the business gate:
// a step calls the legacy read/submit services, which acquire the business
// gate themselves. The OS releases this lock on crash without consuming an
// evidence round.
export async function withDailyWorkflowStepGate(work, runtime = paths) {
  return withGateLock(join(ensureGateRoot(runtime), 'step-gate.db'), work);
}

export function assertLegacyDailyUnowned(date = cstDateStr(), runtime = paths) {
  for (const candidate of new Set([date, cstDateStr()])) {
    if (readDailyWorkflowSlot(candidate, { runtime }))
      throw dailyWorkflowError('DAILY_WORKFLOW_OWNED', 'This date has a daily-workflow run. Continue through daily-workflow.');
  }
}
