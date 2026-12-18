import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, atomicWriteText, buildActionItems, buildFeishuEnvelope, buildMarkdownArtifact } from '../artifacts/builders.js';
import { contentDigest } from '../cli/agent-result.js';
import { reloadConfig } from '../config.js';
import { safeExecFileSync } from '../install/process.js';
import { upsertDailyAdmittedActions } from './action-item-service.js';
import { archiveBriefingEmails } from './daily-pending.js';
import { validateDailyEvidenceFreshness } from './daily-analysis-submission.js';
import { verifyDailyRun } from './daily-verification.js';
import {
  approvedDailyComponents, createDailyEffectLedger, createDailyFeishuTask, dailyDeliveryApprovalHash,
  dailyDeliveryAuthorization, readBackDailyFeishu, sameDailyDeliveryAuthorization, sealedDailyDeliveryAuthorization, sendDailyCard,
} from './daily-workflow-effects.js';
import { dailyWorkflowError, readOptionalDailyJson, saveDailyWorkflowSlot } from './daily-workflow-state.js';
import { buildArtifactManifest } from './pipeline-artifacts.js';
import { markPipelineRunCompleted, readPipelineRun } from './pipeline-cursor.js';
import { dailyRunCounts, recordPipelineEvent } from './pipeline-telemetry.js';
import {
  deriveDeliveryStatusFromEffects,
  resolveVerifiedDailyWorkflowMarkdown,
  updateDailyReportDelivery,
} from './daily-report-store.js';

const writer = fileURLToPath(new URL('../../scripts/pipeline/obsidian-writer.js', import.meta.url));
const confirmed = { status: 'confirmed' };
const skipped = { status: 'skipped' };
const notAttempted = 'DELIVERY_NOT_ATTEMPTED';
const settled = receipt => ['confirmed', 'skipped'].includes(receipt.status);

function safeUpdateDailyReportDelivery(db, payload) {
  try {
    updateDailyReportDelivery(db, payload);
  } catch (error) {
    console.warn('[daily-workflow] daily_reports delivery sync skipped:', error?.message || error);
  }
}

function syncReportDelivery(slot, { runtime, briefing }, { deliveredAt = null, prepareReport, verification }) {
  const effects = slot.delivery.effects;
  const markdown = resolveVerifiedDailyWorkflowMarkdown(runtime, briefing);
  const delivery = {
    deliveryStatus: deriveDeliveryStatusFromEffects(effects, slot.state),
    delivery: effects,
    markdownRoot: markdown.file_root,
    markdownPath: markdown.file_path,
    deliveredAt,
  };
  try {
    prepareReport(delivery);
  } catch (error) {
    if (error.code !== 'DAILY_REPORT_SYNC_FAILED') throw error;
    error.details = {
      run_id: slot.run_id, state: slot.state, verification, effects,
      ...(slot.reason_code ? { reason_code: slot.reason_code } : {}),
      ...(slot.delivery.report_sync_pending ? { report_sync_pending: true } : {}),
      next_action: { action: 'reconcile', args: { run_id: slot.run_id } },
    };
    error.retryable = true;
    throw error;
  }
  if (slot.delivery.report_sync_pending) {
    delete slot.delivery.report_sync_pending;
    saveDailyWorkflowSlot(slot);
  }
}

export function repairFinalDailyReportIndex(slot, bundle, prepareReport) {
  if (!slot.delivery.report_sync_pending) {
    slot.delivery.report_sync_pending = true;
    saveDailyWorkflowSlot(slot);
  }
  const deliveredAt = slot.state === 'finished' ? readPipelineRun(bundle.db, slot.run_id)?.completedAt ?? null : null;
  syncReportDelivery(slot, bundle, { deliveredAt, prepareReport, verification: slot.delivery.result.verification });
}

function resolveDailyReportBatchSeq(db, runId) {
  if (!db || typeof db.prepare !== 'function' || !runId) return 1;
  const table = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'daily_reports'").get();
  if (!table) return 1;
  const row = db.prepare('SELECT batch_seq FROM daily_reports WHERE run_id = ?').get(runId);
  const seq = Number(row?.batch_seq);
  if (!row || !Number.isSafeInteger(seq) || seq < 1) {
    throw dailyWorkflowError('DAILY_ARTIFACT_CHECK_FAILED', 'Daily report batch sequence is unavailable for this run');
  }
  return seq;
}

function stageArtifacts(slot, bundle, authorization, inputs) {
  const { db, runtime } = bundle;
  const presentation = {
    ...inputs,
    presentationVersion: slot.delivery.presentation_version,
    batchSeq: slot.delivery.batch_seq ?? 1,
  };
  const markdown = authorization.obsidian ? buildMarkdownArtifact(presentation) : null;
  if (markdown && slot.after_run_id) {
    const { start_exclusive, end_inclusive } = inputs.briefing.cursor;
    markdown.filename = markdown.filename.replace(/\.md$/u, `--${start_exclusive}-${end_inclusive}.md`);
  }
  const feishu = authorization.feishu_card ? buildFeishuEnvelope(presentation) : null;
  const actionItems = buildActionItems(inputs);
  const manifest = buildArtifactManifest({
    ...inputs, markdownFilename: markdown?.filename, hasFeishu: Boolean(feishu),
    generatedAt: slot.delivery.created_at,
  });
  const artifacts = [[runtime.actionItems, actionItems], [runtime.artifactManifest, manifest],
    ...(feishu ? [[runtime.feishuCard, feishu]] : [])];
  if (!slot.delivery.staged) {
    if (markdown) atomicWriteText(join(runtime.obsidianOut, markdown.filename), markdown.markdown);
    for (const [file, value] of artifacts) atomicWriteJson(file, value);
    recordPipelineEvent(db, { runId: slot.run_id, eventName: 'artifacts_built',
      ...dailyRunCounts({ briefing: inputs.briefing, pack: bundle.pack }) });
    const check = verifyDailyRun({ db, runId: slot.run_id, runtimePaths: runtime, requireMarkdown: Boolean(authorization.obsidian) });
    if (!check.ok) throw dailyWorkflowError('DAILY_ARTIFACT_CHECK_FAILED', 'Staged daily artifacts could not be verified', { checks: check.checks });
    slot.delivery.staged = true;
    saveDailyWorkflowSlot(slot);
  }
  for (const [file, value] of artifacts) {
    if (contentDigest(readOptionalDailyJson(file)) !== contentDigest(value))
      throw dailyWorkflowError('DAILY_ARTIFACT_CHECK_FAILED', 'A staged artifact no longer matches the sealed run');
  }
  if (markdown) {
    const staged = join(runtime.obsidianOut, markdown.filename);
    const stored = existsSync(staged) ? staged : join(runtime.obsidianArchive, markdown.filename);
    if (readFileSync(stored, 'utf8') !== markdown.markdown)
      throw dailyWorkflowError('DAILY_ARTIFACT_CHECK_FAILED', 'The daily Markdown no longer matches the sealed run');
  }
  return { actionItems, manifest, feishu };
}

function writeVault({ runtime, authorization, manifest }) {
  safeExecFileSync(process.execPath, [writer, '--digest-only', '--from-dir', runtime.obsidianOut, '--manifest', runtime.artifactManifest,
    '--expected-vault-config', contentDigest(authorization.obsidian)], { encoding: 'utf8', timeout: 30_000 });
  for (const filename of manifest.files.markdown) {
    const origin = join(runtime.obsidianOut, filename);
    const destination = join(runtime.obsidianArchive, filename);
    mkdirSync(dirname(destination), { recursive: true });
    if (existsSync(destination) && readFileSync(destination, 'utf8') !== readFileSync(origin, 'utf8'))
      throw new Error('An existing archive belongs to different content');
    renameSync(origin, destination);
  }
  return confirmed;
}

async function sendTasks({ db, tasks, target, ledger, observe, mayWrite }) {
  let count = 0;
  let pending = false;
  for (const item of tasks) {
    if (!mayWrite()) return { status: 'pending', reason_code: 'DAILY_DELIVERY_AUTHORIZATION_CHANGED' };
    const row = db.prepare('SELECT id,status,feishu_task_id FROM action_items WHERE admission_key=?').get(item.admission_key);
    const receipt = await ledger.execute('feishu_tasks', item.admission_key,
      key => createDailyFeishuTask({ target, item, key, observe }), {
        eligible: row?.status === 'pending' && !row.feishu_task_id,
        verify: receiptId => readBackDailyFeishu({ target, receiptId, kind: 'feishu_tasks', observe }),
        afterAcceptance: row && (receiptId => db.prepare(
          'UPDATE action_items SET obsidian_task=1,feishu_task_id=? WHERE id=? AND feishu_task_id IS NULL',
        ).run(receiptId, row.id)),
      });
    if (receipt.status === 'confirmed') count += 1;
    if (receipt.reason_code === notAttempted) pending = true;
    else if (!settled(receipt)) return { ...receipt, confirmed: count, planned: tasks.length };
  }
  if (pending) return { status: 'pending', reason_code: notAttempted, confirmed: count, planned: tasks.length };
  return { status: count ? 'confirmed' : 'skipped', confirmed: count, planned: tasks.length };
}

export async function finishConfiguredDaily({
  slot, bundle, inputs, observe, knowledgeDecisions = [], approvedComponents, approvedAuthorizationHash,
  validateNewDelivery, prepareReport, runKnowledge, reconcileOnly, explicitReconcile, resumeAllowed,
}) {
  reloadConfig();
  const current = dailyDeliveryAuthorization();
  const currentHash = contentDigest(current);
  const sealed = slot.delivery;
  const hash = sealed?.authorization_hash ?? currentHash;
  const authorizationMatches = hash === currentHash;
  const authorization = authorizationMatches ? current : explicitReconcile ? sealedDailyDeliveryAuthorization(slot) : null;
  const allowed = authorization ? approvedDailyComponents(authorization) : [];
  const decisionHash = contentDigest(knowledgeDecisions);
  const approvalDetails = { allowed_delivery: allowed,
    next_action: { action: 'finish', args: { run_id: slot.run_id, mode: 'report_only' } } };
  if (!explicitReconcile && !authorizationMatches) {
    if (slot.state !== 'finished') {
      slot.state = 'reconcile';
      slot.reason_code = 'DAILY_DELIVERY_AUTHORIZATION_CHANGED';
      saveDailyWorkflowSlot(slot);
      safeUpdateDailyReportDelivery(bundle.db, {
        runId: slot.run_id,
        deliveryStatus: deriveDeliveryStatusFromEffects(sealed?.effects ?? null, slot.state),
        delivery: sealed?.effects ?? null,
        deliveredAt: null,
      });
      return { effects: sealed.effects ?? {}, verification: { scope: 'delivery', ok: false },
        reason_code: 'DAILY_DELIVERY_AUTHORIZATION_CHANGED' };
    }
    throw dailyWorkflowError('DAILY_DELIVERY_AUTHORIZATION_CHANGED', 'Configured delivery no longer matches the sealed authorization');
  }
  if (reconcileOnly && slot.state !== 'finished' && !sealed?.staged)
    throw dailyWorkflowError('DAILY_RUN_EXPIRED', 'This run has no staged delivery to reconcile');
  if (!authorization && slot.state !== 'finished')
    throw dailyWorkflowError('DAILY_DELIVERY_AUTHORIZATION_CHANGED', 'The original delivery target is unavailable');
  if (!allowed.length && slot.state !== 'finished')
    throw dailyWorkflowError('DAILY_DELIVERY_NOT_AUTHORIZED', 'No daily delivery component is authorized');
  if (!reconcileOnly && !sealed && (!approvedComponents || approvedAuthorizationHash === undefined))
    throw dailyWorkflowError('DAILY_DELIVERY_APPROVAL_REQUIRED', 'First delivery requires the approved components and authorization hash', approvalDetails);
  if (approvedComponents && (approvedComponents.length !== allowed.length
    || allowed.some(component => !approvedComponents.includes(component))))
    throw dailyWorkflowError('DAILY_DELIVERY_COMPONENTS_MISMATCH', 'Configured delivery does not match the approved components', approvalDetails);
  if (approvedAuthorizationHash !== undefined && approvedAuthorizationHash !== dailyDeliveryApprovalHash(slot, hash))
    throw dailyWorkflowError('DAILY_DELIVERY_AUTHORIZATION_CHANGED', 'Configured delivery does not match the approved target and configuration', approvalDetails);
  if (slot.state === 'finished') {
    if ((explicitReconcile || sealed.report_sync_pending)
      && sealed.result?.verification?.scope === 'delivery' && sealed.result.verification.ok === true)
      repairFinalDailyReportIndex(slot, bundle, prepareReport);
    return sealed.result;
  }
  if (!sealed) validateNewDelivery(allowed);
  if (!explicitReconcile) prepareReport();
  const { db, runtime, briefing } = bundle;
  if (!reconcileOnly) {
    const { evidence } = inputs;
    const refIds = evidence.refs.filter(ref => ref.source_observation?.kind === 'local_parse').map(ref => ref.ref_id);
    try {
      if (refIds.length) validateDailyEvidenceFreshness({ db, evidence, refIds });
    } catch (error) {
      if (error.code !== 'SOURCE_FINGERPRINT_MISMATCH') throw error;
      const delivery_block = { reason_code: error.code, attachment_id: error.details.attachment_id,
        recovery: 'restore_attachment_and_retry_finish' };
      slot.delivery_block = delivery_block;
      saveDailyWorkflowSlot(slot);
      error.details = { ...error.details, delivery_block, next_action: null };
      throw error;
    }
    if (slot.delivery_block) {
      delete slot.delivery_block;
      saveDailyWorkflowSlot(slot);
    }
  }
  if (!slot.delivery) {
    slot.delivery = {
      authorization_hash: hash, authorization, decision_hash: decisionHash, knowledge_decisions: knowledgeDecisions,
      created_at: new Date().toISOString(), presentation_version: 2,
      batch_seq: resolveDailyReportBatchSeq(db, slot.run_id),
    };
    slot.state = 'finishing';
    saveDailyWorkflowSlot(slot);
  } else if (knowledgeDecisions.length && decisionHash !== slot.delivery.decision_hash) {
    throw dailyWorkflowError('IDEMPOTENCY_CONFLICT', 'Delivery already bound to different knowledge decisions');
  }
  const { actionItems, manifest, feishu } = stageArtifacts(slot, bundle, authorization, inputs);
  const items = actionItems.flatMap(group => group.items);
  const tasks = authorization.feishu_tasks ? items.filter(item => item.deadline) : [];
  const taskAdmissions = authorization.local_actions ? items.map(item => item.admission_key) : [];
  const ledger = createDailyEffectLedger({ db, slot, authorizationHash: hash, taskAdmissions, reconcileOnly });
  const mayWrite = () => reconcileOnly || sameDailyDeliveryAuthorization(hash);
  const counts = dailyRunCounts({ briefing, pack: bundle.pack });
  if (!reconcileOnly) recordPipelineEvent(db, { runId: slot.run_id, eventName: 'deploy_started', ...counts });
  const handlers = {
    obsidian: () => ledger.execute('obsidian', 'vault', () => writeVault({ runtime, authorization, manifest })),
    local_actions: () => ledger.execute('local_actions', 'action-items', () => ({
      ...confirmed, inserted: upsertDailyAdmittedActions(db, actionItems),
    }), { transactional: true }),
    archive_mail: () => ledger.execute('archive_mail', 'mail-archive', () => ({
      ...confirmed, archived: archiveBriefingEmails(db, briefing.emails.map(email => email.message_id)).changes,
    }), { transactional: true }),
    knowledge: () => runKnowledge(ledger, slot.delivery.knowledge_decisions, mayWrite),
    feishu_tasks: () => sendTasks({ db, tasks, target: authorization.feishu_tasks, ledger, observe, mayWrite }),
    feishu_card: () => ledger.execute('feishu_card', 'card',
      key => sendDailyCard({ target: authorization.feishu_card, card: feishu.card, key, observe }),
      { verify: receiptId => readBackDailyFeishu({ target: authorization.feishu_card, receiptId, kind: 'feishu_card', observe }) }),
  };
  const effects = {};
  let pending = false;
  let reason;
  for (const [kind, handler] of Object.entries(handlers)) {
    if (!allowed.includes(kind)) effects[kind] = skipped;
    else if (reason) effects[kind] = slot.delivery.effects?.[kind] ?? { status: 'pending' };
    else {
      if (!mayWrite()) {
        reason = 'DAILY_DELIVERY_AUTHORIZATION_CHANGED';
        effects[kind] = slot.delivery.effects?.[kind] ?? { status: 'pending' };
        continue;
      }
      effects[kind] = await handler();
      if (effects[kind].reason_code === notAttempted) pending = true;
      else if (!settled(effects[kind])) reason = effects[kind].reason_code ?? 'DELIVERY_OUTCOME_UNKNOWN';
    }
  }
  slot.delivery.effects = effects;
  if (!reason && pending && (!resumeAllowed || !explicitReconcile || !authorizationMatches))
    reason = authorizationMatches ? notAttempted : 'DAILY_DELIVERY_AUTHORIZATION_CHANGED';
  if (reason || pending) {
    slot.state = reason ? 'reconcile' : 'finishing';
    if (reason) slot.reason_code = reason;
    else delete slot.reason_code;
    saveDailyWorkflowSlot(slot);
    const verification = { scope: 'delivery', ok: false };
    syncReportDelivery(slot, bundle, { prepareReport, verification });
    return { effects, verification, ...(reason ? { reason_code: reason } : {}) };
  }
  atomicWriteJson(runtime.deployState, { [slot.report_date]: { status: 'done', run_id: slot.run_id } });
  markPipelineRunCompleted(db, slot.run_id);
  recordPipelineEvent(db, { runId: slot.run_id, eventName: 'deploy_completed', ...counts });
  const check = verifyDailyRun({ db, runId: slot.run_id, runtimePaths: runtime,
    requireDeploy: true, requireMarkdown: Boolean(authorization.obsidian) });
  const result = { effects, verification: { scope: 'delivery', ok: check.ok, checks: check.checks } };
  if (!check.ok) {
    slot.state = 'blocked';
    slot.reason_code = 'DAILY_DEPLOY_VERIFICATION_FAILED';
  } else {
    slot.state = 'finished';
    delete slot.reason_code;
    delete slot.delivery_block;
  }
  slot.delivery.result = result;
  slot.delivery.report_sync_pending = true;
  saveDailyWorkflowSlot(slot);
  repairFinalDailyReportIndex(slot, bundle, prepareReport);
  return result;
}
