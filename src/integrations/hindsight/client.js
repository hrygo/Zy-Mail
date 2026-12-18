import { execFileSync } from 'node:child_process';
import { providerFor } from '../../platform/credentials/index.js';
import { resolveHindsightConfig } from './config.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const text = (x, max) => typeof x === 'string' && x.length > 0 && x.length <= max;
class ProviderError extends Error {
  constructor(code, status = null) { super(code); this.code = code; this.status = status; }
}
function defaultCredentialReader({service, account, remaining_ms}) {
  const provider = providerFor();
  if (!provider) throw new ProviderError('credential_unavailable');
  return provider.getPassword({service, account, exec: (file, args, options) => execFileSync(file, args,
    {...options, timeout: Math.max(1, Math.min(remaining_ms, 3000)), stdio: ['pipe', 'pipe', 'pipe']})});
}
const emptyCaps = (configured, state, reasons = []) => ({configured, state, reasons, recall: false, async_retain: false,
  idempotent_operation: false, operation_read: false, document_delete: false, source_lineage: false});
const warning = error => error instanceof ProviderError ? error.code : 'request_failed';

/** Constructor and status are pure. Only an explicit operation probes this configured bank. */
export function createHindsightProvider({config = {}, fetch: fetchImpl = globalThis.fetch,
  credentialReader = defaultCredentialReader, clock = () => new Date()} = {}) {
  let current = null, cached = null, cacheUntil = 0, probing = null, writeDenied = false;
  const now = () => +new Date(clock());
  function settings() {
    const resolved = resolveHindsightConfig(typeof config === 'function' ? config() : config);
    if (current?.fingerprint !== resolved.fingerprint) { current = resolved; cached = null; cacheUntil = 0; probing = null; writeDenied = false; }
    return resolved;
  }
  function status() { const r = settings(); return {state: cached?.state ?? r.state, configured: r.config.enabled,
    fingerprint: r.fingerprint, bank_id: r.config.bank_id, reasons: cached?.reasons ?? r.reasons}; }
  async function request(path, {method = 'GET', body, signal, deadline = Date.now() + 3000, maxBytes = 256 * 1024} = {}) {
    const r = settings();
    if (!r.config.enabled) throw new ProviderError('disabled');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ProviderError('timeout');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) controller.abort();
    let timer;
    const timeout = new Promise((_, reject) => {timer = setTimeout(() => {controller.abort(); reject(new ProviderError('timeout'));}, remaining);});
    const perform = async () => {
      const headers = {'Accept': 'application/json', 'User-Agent': 'zy-mail-hindsight/1'};
      if (r.config.credential_service) {
        let key;
        try { key = await credentialReader({service: r.config.credential_service, account: r.config.credential_account, remaining_ms: remaining}); }
        catch { throw new ProviderError('credential_unavailable'); }
        if (!text(key, 8192) || /[\r\n]/.test(key)) throw new ProviderError('credential_unavailable');
        headers.Authorization = `Bearer ${key}`;
      }
      if (settings().fingerprint !== r.fingerprint) throw new ProviderError('configuration_changed');
      if (controller.signal.aborted || Date.now() >= deadline) throw new ProviderError('timeout');
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (body !== undefined && Buffer.byteLength(JSON.stringify(body)) > 400 * 1024) throw new ProviderError('request_too_large');
      const response = await fetchImpl(`${r.config.endpoint}${path}`, {method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal, redirect: 'error'});
      if (response.redirected || (response.status >= 300 && response.status < 400)) throw new ProviderError('redirect_refused');
      if (!response.ok) throw new ProviderError(response.status === 401 || response.status === 403 ? 'access_denied' : `http_${response.status}`, response.status);
      if (!/application\/(?:[\w.+-]*\+)?json/i.test(response.headers.get('content-type') || '')) throw new ProviderError('invalid_response');
      const reader = response.body?.getReader();
      if (!reader) throw new ProviderError('invalid_response');
      const chunks = []; let bytes = 0;
      try { while (true) { const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength;
        if (bytes > maxBytes) throw new ProviderError('response_too_large'); chunks.push(Buffer.from(part.value)); }
      } catch (error) { await reader.cancel().catch(() => {}); throw error; }
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ProviderError('invalid_response'); }
    };
    try { return await Promise.race([perform(), timeout]); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  const bankPath = () => `/v1/default/banks/${encodeURIComponent(settings().config.bank_id)}`;
  async function capabilities({signal, deadline = Date.now() + settings().config.recall_timeout_ms, refresh = false} = {}) {
    const r = settings();
    if (!r.config.enabled) return emptyCaps(false, 'disabled', r.reasons);
    if (!refresh && cached && now() < cacheUntil) return cached;
    if (probing) return probing;
    const fingerprint = r.fingerprint;
    const work = async () => {
      try {
        const spec = await request('/openapi.json', {signal, deadline, maxBytes: 4 * 1024 * 1024});
        if (!/^3\./.test(spec.openapi || '') || !/hindsight/i.test(spec.info?.title || '')) throw new ProviderError('incompatible_api');
        const has = (path, method, id) => spec.paths?.[`/v1/default/banks/{bank_id}${path}`]?.[method]?.operationId === id;
        const schema = name => spec.components?.schemas?.[name]?.properties ?? {};
        const recall = has('/memories/recall', 'post', 'recall_memories') && schema('RecallRequest').tags !== undefined && schema('RecallRequest').tags_match !== undefined;
        const bankConfig = has('/config', 'get', 'get_bank_config') && schema('BankConfigResponse').bank_id !== undefined;
        if ((!bankConfig && !has('/profile', 'get', 'get_bank_profile')) || !recall) throw new ProviderError('incompatible_api');
        if (settings().fingerprint !== fingerprint) throw new ProviderError('configuration_changed');
        const bank = await request(`${bankPath()}${bankConfig ? '/config' : '/profile'}`, {signal, deadline});
        if (bank.bank_id !== r.config.bank_id || (!bankConfig && typeof bank.name !== 'string')) throw new ProviderError('bank_mismatch');
        const caps = emptyCaps(true, 'read_only'); caps.recall = true;
        caps.source_lineage = schema('RecallResult').document_id !== undefined && schema('RecallResult').metadata !== undefined
          && schema('RecallResult').source_fact_ids !== undefined && schema('RecallResponse').source_facts !== undefined;
        caps.operation_read = has('/operations/{operation_id}', 'get', 'get_operation_status');
        caps.document_delete = has('/documents/{document_id}', 'delete', 'delete_document') && has('/documents/{document_id}', 'get', 'get_document');
        caps.idempotent_operation = schema('RetainRequest').operation_id !== undefined;
        caps.async_retain = r.config.allow_write && !writeDenied && has('/memories', 'post', 'retain_memories') && schema('RetainRequest').async !== undefined
          && caps.idempotent_operation && caps.operation_read && caps.document_delete && caps.source_lineage;
        caps.state = caps.async_retain ? 'ready' : 'read_only';
        caps.reasons = caps.async_retain ? [] : [r.config.allow_write ? 'write_capability_unconfirmed' : 'write_disabled'];
        if (settings().fingerprint === fingerprint) {cached = caps; cacheUntil = now() + 60_000;}
        return caps;
      } catch (error) {
        const caps = emptyCaps(true, 'degraded', [warning(error)]);
        if (settings().fingerprint === fingerprint) {cached = caps; cacheUntil = now() + 60_000;}
        return caps;
      }
    };
    probing = work();
    try { return await probing; } finally { probing = null; }
  }
  const unavailable = error => ({state: 'unavailable', items: [], warnings: [warning(error)], usage: 'unknown'});
  async function recall({query, scope_id, account_key, query_timestamp, max_tokens, signal} = {}) {
    const r = settings();
    if (!r.config.enabled) return {state: 'disabled', items: [], reason: r.reasons[0], usage: 'unknown'};
    if (!text(query, 512) || !text(account_key, 128) || !r.config.scopes.includes(scope_id)) return unavailable(new ProviderError('invalid_query_scope'));
    const deadline = Date.now() + r.config.recall_timeout_ms;
    const caps = await capabilities({signal, deadline});
    if (settings().fingerprint !== r.fingerprint) return unavailable(new ProviderError('configuration_changed'));
    if (!caps.recall) return unavailable(new ProviderError(caps.reasons[0] || 'capability_unavailable'));
    const budget = Math.min(max_tokens ?? r.config.recall_max_tokens, r.config.recall_max_tokens);
    if (!Number.isSafeInteger(budget) || budget < 2) return unavailable(new ProviderError('invalid_budget'));
    const factsBudget = Math.min(500, Math.floor(budget / 3));
    try {
      const response = await request(`${bankPath()}/memories/recall`, {method: 'POST', signal, deadline, body: {
        query, query_timestamp, budget: 'low', max_tokens: budget - factsBudget, types: ['world', 'experience', 'observation'],
        tags: [`zymail-account:${account_key}`, `zymail-scope:${scope_id}`], tags_match: 'all_strict',
        include: {entities: null, chunks: null, source_facts: {max_tokens: factsBudget, max_tokens_per_observation: factsBudget}},
      }});
      if (!Array.isArray(response.results)) throw new ProviderError('invalid_response');
      const pick = value => ({id: value.id, text: value.text, type: value.type, document_id: value.document_id,
        metadata: value.metadata, source_fact_ids: value.source_fact_ids});
      return {state: 'complete', items: response.results.slice(0, 30).filter(v => text(v.id, 256) && text(v.text, 8000)).map(pick),
        source_facts: Object.fromEntries(Object.entries(response.source_facts || {}).slice(0, 60).map(([id, item]) => [id, pick(item)])),
        source_facts_truncated: response.source_facts_truncated === true, warnings: [], usage: 'unknown'};
    } catch (error) { return unavailable(error); }
  }
  function writeFailure(error, operation_id = null) {
    if (error?.status === 401 || error?.status === 403) {writeDenied = true; if (cached) cached = {...cached, async_retain: false, state: 'read_only', reasons: ['write_access_denied']};}
    const noEffect = [400, 401, 403, 404, 405, 413, 422, 429].includes(error?.status);
    return {state: noEffect ? 'failed' : 'unknown', effect_state: noEffect ? 'none' : 'unknown', operation_id,
      warnings: [warning(error)], usage: 'unknown', retryable: error?.status === 429};
  }
  async function retainBatch({items, operation_id, signal} = {}) {
    if (!settings().config.enabled || !settings().config.allow_write) return {state: 'disabled', effect_state: 'none', usage: 'unknown'};
    const fingerprint = settings().fingerprint;
    const deadline = Date.now() + 3000, caps = await capabilities({signal, deadline});
    if (settings().fingerprint !== fingerprint) return {state: 'disabled', effect_state: 'none', warnings: ['configuration_changed'], usage: 'unknown'};
    if (!caps.async_retain) return {state: 'disabled', effect_state: 'none', warnings: caps.reasons, usage: 'unknown'};
    if (!UUID.test(operation_id || '') || !Array.isArray(items) || !items.length || items.length > 10
      || items.some(i => !text(i.content, 16000) || Array.from(i.content).length > 8000 || !text(i.document_id, 256)
        || !settings().config.scopes.includes(i.metadata?.zymail_scope))) return {state: 'failed', effect_state: 'none', warnings: ['invalid_items'], usage: 'unknown'};
    const safeItems = items.map(({content, document_id, metadata, tags}) => ({content, document_id, metadata, tags, update_mode: 'replace', context: 'Zy-Mail verified local knowledge'}));
    try {
      const response = await request(`${bankPath()}/memories`, {method: 'POST', signal, deadline, body: {items: safeItems, async: true, operation_id}});
      if (response.success !== true || response.async !== true || response.operation_id !== operation_id || response.bank_id !== settings().config.bank_id
        || (response.operation_ids && (response.operation_ids.length !== 1 || response.operation_ids[0] !== operation_id))) throw new ProviderError('unconfirmed_acceptance');
      return {state: 'accepted', effect_state: 'executing', operation_id, warnings: [], usage: 'unknown'};
    } catch (error) { return writeFailure(error, operation_id); }
  }
  async function readOperation({operation_id, signal} = {}) {
    if (!settings().config.enabled) return {state: 'disabled', effect_state: 'unknown', usage: 'unknown'};
    if (!UUID.test(operation_id || '')) return {state: 'unknown', effect_state: 'unknown', warnings: ['invalid_operation_id'], usage: 'unknown'};
    try {
      const caps = await capabilities({signal});
      if (!caps.operation_read) throw new ProviderError('operation_read_unavailable');
      const response = await request(`${bankPath()}/operations/${encodeURIComponent(operation_id)}`, {signal});
      if (response.operation_id !== operation_id) throw new ProviderError('operation_mismatch');
      if (response.status === 'completed') return {state: 'verified', effect_state: 'applied', operation_id, usage: 'unknown'};
      if (['pending', 'processing'].includes(response.status)) return {state: 'accepted', effect_state: 'executing', operation_id, usage: 'unknown'};
      // Failed/cancelled may already have partially processed items; this API does not prove no effect.
      return {state: 'unknown', effect_state: 'unknown', operation_id, warnings: ['operation_requires_reconciliation'], usage: 'unknown'};
    } catch (error) { return {state: 'unknown', effect_state: 'unknown', operation_id, warnings: [warning(error)], usage: 'unknown'}; }
  }
  async function readDocument({document_id, signal} = {}) {
    if (!settings().config.enabled) return {state: 'disabled', effect_state: 'unknown'};
    if (!text(document_id, 256)) return {state: 'unknown', effect_state: 'unknown'};
    try {
      const result = await request(`${bankPath()}/documents/${encodeURIComponent(document_id)}`, {signal});
      return result.document_id === document_id || result.id === document_id ? {state: 'present', effect_state: 'applied'} : {state: 'unknown', effect_state: 'unknown'};
    } catch (error) { return error?.status === 404 ? {state: 'absent', effect_state: 'none'} : {state: 'unknown', effect_state: 'unknown'}; }
  }
  async function deleteDocument({document_id, signal} = {}) {
    if (!settings().config.enabled || !settings().config.allow_write) return {state: 'disabled', effect_state: 'none'};
    const fingerprint = settings().fingerprint;
    const caps = await capabilities({signal});
    if (settings().fingerprint !== fingerprint) return {state: 'disabled', effect_state: 'none'};
    if (!caps.async_retain || !text(document_id, 256)) return {state: 'disabled', effect_state: 'none', warnings: caps.reasons};
    try {
      const response = await request(`${bankPath()}/documents/${encodeURIComponent(document_id)}`, {method: 'DELETE', signal});
      if (response.success !== true || response.document_id !== document_id) throw new ProviderError('unconfirmed_delete');
      return {state: 'verified', effect_state: 'applied', operation_id: null, usage: 'unknown'};
    } catch (error) { return writeFailure(error); }
  }
  return Object.freeze({status, capabilities, recall, retainBatch, readOperation, readDocument, deleteDocument});
}
