import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { contentDigest } from '../cli/agent-result.js';
import { config, reloadConfig } from '../config.js';
import { safeExecFileSync } from '../install/process.js';
import { createOperationService } from '../knowledge/operations.js';

const PROVIDER_ID = /^[A-Za-z0-9_-]{1,200}$/;

export function dailyDeliveryAuthorization(source = config) {
  const allowed = source.dailyDelivery;
  const vault = allowed.obsidian && source.obsidian?.dailyDigest ? source.obsidian : null;
  const feishu = (allowed.feishu_card || allowed.feishu_tasks) ? source.feishu : null;
  const providerReady = feishu && /^ou_[A-Za-z0-9_-]+$/.test(feishu.userId) && Boolean(feishu.cli);
  const cardTarget = providerReady && ['user', 'bot'].includes(feishu.as)
    && (feishu.as !== 'bot' || !feishu.chatId || /^oc_[A-Za-z0-9_-]+$/.test(feishu.chatId));
  const card = allowed.feishu_card && cardTarget
    ? { cli: feishu.cli, userId: feishu.userId, as: feishu.as, chatId: feishu.chatId } : null;
  const tasks = allowed.feishu_tasks && allowed.local_actions && providerReady && feishu.taskCreationEnabled
    ? { cli: feishu.cli, userId: feishu.userId, as: 'user' } : null;
  return { obsidian: vault, local_actions: allowed.local_actions, archive_mail: allowed.archive_mail,
    feishu_card: card, feishu_tasks: tasks, knowledge: allowed.knowledge };
}

export function approvedDailyComponents(authorization = dailyDeliveryAuthorization()) {
  return Object.entries(authorization).filter(([, permission]) => Boolean(permission)).map(([name]) => name);
}

function displayLocalPath(path) {
  const target = resolve(path);
  const fromHome = relative(homedir(), target);
  if (!fromHome) return '~';
  if (!isAbsolute(fromHome) && fromHome !== '..' && !fromHome.startsWith(`..${sep}`)) {
    return `~/${fromHome.split(sep).join('/')}`;
  }
  return target;
}

export function dailyDeliveryTargets(authorization) {
  const targets = {};
  const vault = authorization.obsidian;
  if (vault) {
    targets.obsidian = {
      vault: displayLocalPath(vault.vaultPath),
      digest_directory: displayLocalPath(vault.emailDir || join(vault.vaultPath, '3-Resources', '邮件')),
      ...(vault.dailyNotesDir ? { daily_notes_directory: displayLocalPath(vault.dailyNotesDir) } : {}),
    };
  }
  for (const component of ['local_actions', 'archive_mail', 'knowledge']) {
    if (authorization[component]) targets[component] = { scope: 'local' };
  }
  for (const component of ['feishu_card', 'feishu_tasks']) {
    const target = authorization[component];
    if (!target) continue;
    const chat = target.as === 'bot' && target.chatId;
    targets[component] = { type: chat ? 'chat' : 'user', id: chat || target.userId, as: target.as };
  }
  return targets;
}

export function dailyDeliveryApprovalHash(slot, authorizationHash) {
  return contentDigest([slot.run_id, slot.analysis_hash, authorizationHash]);
}

export function sealedDailyDeliveryAuthorization(slot) {
  const authorization = slot.delivery?.authorization;
  return authorization && contentDigest(authorization) === slot.delivery.authorization_hash ? authorization : null;
}

export function sameDailyDeliveryAuthorization(hash) {
  reloadConfig();
  return contentDigest(dailyDeliveryAuthorization()) === hash;
}

function lark(target, args, options, observe, effect) {
  observe(effect);
  const result = JSON.parse(safeExecFileSync(target.cli, args, {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024, ...options,
  }));
  if (result.ok === false || (result.code !== undefined && result.code !== 0))
    throw new Error('Feishu did not return a provider receipt');
  return result.data;
}

function accepted(receiptId) {
  if (typeof receiptId !== 'string' || !PROVIDER_ID.test(receiptId))
    throw new Error('Feishu provider identity is unavailable');
  return { status: 'sent_unverified', receipt_id: receiptId, reason_code: 'FEISHU_READBACK_PENDING' };
}

export function sendDailyCard({ target, card, key, observe }) {
  const identity = target.as === 'bot' && target.chatId
    ? ['--chat-id', target.chatId] : ['--user-id', target.userId];
  const data = lark(target, ['im', '+messages-send', '--as', target.as, ...identity,
    '--msg-type', 'interactive', '--content', '-', '--idempotency-key', key],
  { input: JSON.stringify(card) }, observe, { remoteWrite: true, externalNotification: true });
  return accepted(data?.message_id ?? data?.message?.message_id);
}

export function createDailyFeishuTask({ target, item, key, observe }) {
  const task = {
    summary: Array.from(item.description).slice(0, 100).join(''),
    description: item.outcome ?? item.description,
    due: { timestamp: String(Date.parse(`${item.deadline}T00:00:00+08:00`)), is_all_day: true },
    members: [{ id: target.userId, role: 'assignee', type: 'user' }],
    client_token: key,
  };
  const data = lark(target, ['task', 'tasks', 'create', '--as', 'user', '--data', '-'],
    { input: JSON.stringify(task) }, observe, { remoteWrite: true });
  return accepted(data?.task?.guid ?? data?.guid);
}

export function readBackDailyFeishu({ target, receiptId, kind, observe }) {
  if (!PROVIDER_ID.test(receiptId)) return false;
  try {
    if (kind === 'feishu_tasks') {
      const data = lark(target, ['task', 'tasks', 'get', '--as', 'user', '--task-guid', receiptId], {},
        observe, { remoteRead: true });
      return (data?.task?.guid ?? data?.guid) === receiptId;
    }
    const data = lark(target, ['im', '+messages-mget', '--as', target.as, '--message-ids', receiptId, '--no-reactions'], {},
      observe, { remoteRead: true });
    const results = data?.items ?? data?.messages;
    return Array.isArray(results) && results.some(item => item?.message_id === receiptId
      && (!target.chatId || target.as !== 'bot' || item.chat_id === target.chatId));
  } catch {
    return false;
  }
}

export function hasDailyDeliveryOperations(db, runId) {
  return Boolean(db.prepare(`
    SELECT 1 FROM workspace_operations WHERE kind='delivery' AND action LIKE 'daily-workflow:%'
      AND (target_id=? OR request_key=? OR request_key GLOB ?) LIMIT 1
  `).get(runId, runId, `${runId}:*`));
}

export function createDailyEffectLedger({ db, slot, authorizationHash, taskAdmissions, reconcileOnly }) {
  const operations = createOperationService({ db, maxAttempts: 1 });
  const entry = { scope_id: 'local', principal_id: 'local_user', kind: 'delivery', request_key: slot.run_id };
  const plan = reconcileOnly ? db.prepare(`
    SELECT * FROM workspace_operations WHERE kind='delivery' AND action='daily-workflow:plan' AND request_key=?
  `).get(slot.run_id) : operations.begin({ ...entry, action: 'daily-workflow:plan', target_id: slot.run_id,
    request: { run_id: slot.run_id, analysis_hash: slot.analysis_hash, authorization_hash: authorizationHash,
      task_admissions: taskAdmissions, decision_hash: slot.delivery.decision_hash } }).operation;

  async function execute(kind, identity, work, { verify, afterAcceptance, eligible = true, transactional = false } = {}) {
    const request_key = `${slot.run_id}:${identity}`;
    const action = `daily-workflow:${kind}`;
    const row = (reconcileOnly || !eligible) ? db.prepare(`
      SELECT * FROM workspace_operations WHERE kind='delivery' AND action=? AND request_key=? AND parent_operation_id=?
    `).get(action, request_key, plan?.operation_id ?? '') : operations.begin({ ...entry, action, request_key,
      parent_operation_id: plan.operation_id, target_id: slot.run_id,
      request: { run_id: slot.run_id, analysis_hash: slot.analysis_hash, identity, authorization_hash: authorizationHash } }).operation;
    if (!eligible && (!row || row.status === 'pending')) return { status: 'skipped' };
    if (!row || (reconcileOnly && row.status === 'pending'))
      return { status: 'pending', reason_code: 'DELIVERY_NOT_ATTEMPTED' };
    const saveReceipt = (lease, receipt) => operations.succeed(row.operation_id, lease.lease_token,
      { result: receipt, effect_state: receipt.status === 'skipped' ? 'none' : 'applied' });
    let stored;
    if (row.status === 'succeeded') {
      stored = row;
    } else if (row.status === 'running' || row.effect_state === 'unknown') {
      return { status: 'unknown', reason_code: 'DELIVERY_OUTCOME_UNKNOWN' };
    } else if (row.status === 'failed') {
      return { status: 'failed', reason_code: 'DELIVERY_FAILED' };
    } else if (transactional) {
      // Same-database effects and their claims and receipts commit together.
      // On interruption the pending operation can be picked up safely.
      stored = db.transaction(() => {
        const lease = operations.claimLease(row.operation_id);
        const receipt = work();
        if (typeof receipt?.then === 'function') throw new TypeError('Transactional delivery work must be synchronous');
        return saveReceipt(lease, receipt);
      })();
    } else {
      const lease = operations.claimLease(row.operation_id);
      let receipt;
      try {
        const key = contentDigest([kind, request_key, authorizationHash]).slice(0, 40);
        receipt = await work(key);
      } catch {
        operations.fail(row.operation_id, lease.lease_token,
          { code: 'UNKNOWN_EXTERNAL_EFFECT', retryable: false, effect_state: 'unknown' });
        return { status: 'unknown', reason_code: 'DELIVERY_OUTCOME_UNKNOWN' };
      }
      stored = saveReceipt(lease, receipt);
    }
    if (!stored.response_json) return { status: 'unknown', reason_code: 'DELIVERY_RECEIPT_UNAVAILABLE' };
    const receipt = JSON.parse(stored.response_json);
    if (receipt.receipt_id && afterAcceptance) afterAcceptance(receipt.receipt_id);
    if (receipt.status === 'sent_unverified' && verify?.(receipt.receipt_id)) {
      receipt.status = 'confirmed';
      delete receipt.reason_code;
      db.prepare("UPDATE workspace_operations SET response_json=?,updated_at=? WHERE operation_id=? AND status='succeeded'")
        .run(JSON.stringify(receipt), new Date().toISOString(), row.operation_id);
    }
    const { receipt_id: _id, ...safe } = receipt;
    return safe;
  }

  return { execute };
}
