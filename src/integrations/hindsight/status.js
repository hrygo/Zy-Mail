/** Read-only, local evidence for the optional Hindsight projection. */
import { hashCanonical } from '../../workspace/canonical.js';
import { paths } from '../../paths.js';
import { KnowledgeError } from '../../knowledge/errors.js';
import { resolveHindsightConfig } from './config.js';
import { readHindsightCheckpoint } from './sync.js';

const parse = value => { try { return JSON.parse(value ?? 'null'); } catch { return null; } };

export function readHindsightProjectionStatus({db, config = {}, accountNamespace = '', statePath = paths.hindsightSyncState, entryId = null} = {}) {
  const resolved = resolveHindsightConfig(typeof config === 'function' ? config() : config);
  const settings = resolved.config;
  let entry = null;
  if (entryId && db) {
    entry = db.prepare('SELECT entry_id,scope_id,status,current_revision_id FROM knowledge_entries WHERE entry_id=?').get(entryId);
    if (!entry || entry.scope_id !== 'personal') throw new KnowledgeError('OBJECT_NOT_AVAILABLE');
  }
  const target = settings.endpoint && settings.bank_id
    ? hashCanonical('hindsight-sync-target', 1, {account:accountNamespace, endpoint:settings.endpoint, bank_id:settings.bank_id}) : null;
  const actor = target ? `hindsight-sync:${target.slice(7)}` : null;
  const last = db && actor ? db.prepare(`SELECT MAX(updated_at) AS at FROM workspace_operations
    WHERE kind='projection' AND principal_id=? AND action='hindsight_sync_item' AND status='succeeded' AND effect_state='applied'`).get(actor)?.at ?? null : null;
  const base = { configured: settings.enabled, allow_write: settings.allow_write, last_success_at: last };
  if (!settings.enabled || !settings.allow_write) return {
    ...base, state: 'disabled', reason: !settings.enabled ? (resolved.reasons[0] ?? 'disabled') : 'write_disabled',
    ...(entryId ? {entry_id: entryId} : {}),
  };
  if (!db) return {...base, state:'unknown', reason:'database_unavailable', ...(entryId ? {entry_id:entryId} : {})};
  let checkpoint;
  try { checkpoint = readHindsightCheckpoint(statePath).targets[target] ?? null; }
  catch { return {...base, state:'unknown', reason:'checkpoint_unavailable', ...(entryId ? {entry_id:entryId} : {})}; }
  if (checkpoint && (!Number.isSafeInteger(checkpoint.enable_seq) || !Number.isSafeInteger(checkpoint.after_seq)
    || checkpoint.enable_seq < 0 || checkpoint.after_seq < checkpoint.enable_seq))
    return {...base, state:'unknown', reason:'checkpoint_unavailable', ...(entryId ? {entry_id:entryId} : {})};
  const pending = Number(db.prepare(`SELECT COUNT(*) AS n FROM workspace_operations
    WHERE kind='projection' AND principal_id=? AND action='hindsight_sync_item' AND status IN ('pending','running','needs_action')`).get(actor)?.n ?? 0);
  const rawObservation = checkpoint?.last_observation ?? null;
  const safeReasons = new Set(['endpoint_unavailable','write_capability_unavailable','quota_exhausted','payload_expired']);
  const observation = rawObservation && typeof rawObservation === 'object' ? {
    state: ['idle','verified','accepted','deferred','needs_action','failed','unknown','disabled'].includes(rawObservation.state) ? rawObservation.state : 'unknown',
    reason: safeReasons.has(rawObservation.reason) ? rawObservation.reason : null,
    at: typeof rawObservation.at === 'string' && !Number.isNaN(Date.parse(rawObservation.at)) ? rawObservation.at : null,
  } : null;
  const common = {...base, last_success_at:last, pending_count:pending, observed_at:observation?.at ?? null};
  if (!entryId) return {...common, state:observation?.reason ? 'deferred' : checkpoint ? (pending ? 'pending' : 'idle') : 'unknown',
    reason:observation?.reason ?? (checkpoint ? null : 'worker_not_initialized')};
  const eventSeq = db.prepare("SELECT MAX(seq) AS n FROM workspace_events WHERE aggregate_type='knowledge_entry' AND aggregate_id=? AND event_type IN ('revision_written','entry_archived','entry_restored','entry_merged','entry_verified')").get(entryId)?.n ?? null;
  const entryBase = {...common, entry_id:entryId, revision_id:entry.current_revision_id};
  if (!checkpoint) return {...entryBase,state:'unknown',reason:'worker_not_initialized'};
  if (eventSeq !== null && eventSeq > checkpoint.after_seq) return {...entryBase,state:'pending',reason:null,seq:eventSeq};
  if (entry.status !== 'active') return {...entryBase,state:'deferred',reason:'entry_unavailable',seq:eventSeq};
  const item = db.prepare(`SELECT status,effect_state,response_json,updated_at FROM workspace_operations
    WHERE kind='projection' AND principal_id=? AND action='hindsight_sync_item'
      AND json_extract(request_json,'$.entry_id')=? AND json_extract(request_json,'$.revision_id')=?
    ORDER BY created_at DESC, operation_id DESC LIMIT 1`).get(actor,entryId,entry.current_revision_id);
  if (item) {
    const response = parse(item.response_json);
    if (item.status === 'succeeded' && item.effect_state === 'applied')
      return {...entryBase, state:'synced', reason:null, at:item.updated_at};
    if (item.status === 'failed') return {...entryBase, state:'failed', reason:'projection_failed', at:item.updated_at};
    if (item.status === 'succeeded' && item.effect_state === 'none')
      return {...entryBase, state:'deferred', reason:response?.state ?? 'not_projected', at:item.updated_at};
    if (observation?.reason) return {...entryBase, state:'deferred', reason:observation.reason, at:observation.at};
    if (item.status === 'needs_action' || observation?.state === 'unknown') return {...entryBase, state:'deferred', reason:'reconcile_required', at:item.updated_at};
    return {...entryBase, state:'pending', reason:null, at:item.updated_at};
  }
  return {...entryBase,state:'deferred',reason:eventSeq !== null && eventSeq <= checkpoint.enable_seq ? 'predates_enablement' : 'no_projection_record',seq:eventSeq};
}
