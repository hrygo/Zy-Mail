import { createHash } from 'node:crypto';

const bounded = (value, fallback, max) => Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;
export function resolveHindsightConfig(raw = {}) {
  const reasons = [];
  const mode = raw.mode ?? 'auto';
  let endpoint = '';
  if (!['auto', 'off'].includes(mode)) reasons.push('invalid_mode');
  if (raw.endpoint) {
    try {
      const url = new URL(raw.endpoint);
      const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
      if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)) throw new Error();
      if (!loopback && (raw.allow_remote !== true || url.protocol !== 'https:')) throw new Error();
      endpoint = url.href.replace(/\/$/, '');
    } catch { reasons.push('invalid_endpoint'); }
  }
  const bank_id = typeof raw.bank_id === 'string' && /^[\w.-]{1,128}$/.test(raw.bank_id) ? raw.bank_id : '';
  const scopes = raw.scopes ?? ['personal'];
  if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== 'personal') reasons.push('invalid_scopes');
  if (raw.enabled === false) reasons.push('configuration_disabled');
  if (raw.api_key || raw.token || raw.password) reasons.push('plaintext_credential_not_supported');
  const credential_service = raw.credential_service ?? '', credential_account = raw.credential_account ?? '';
  if (typeof credential_service !== 'string' || typeof credential_account !== 'string'
    || credential_service.length > 128 || credential_account.length > 256 || Boolean(credential_service) !== Boolean(credential_account)) reasons.push('invalid_credential_reference');
  const retain_mode = raw.retain_mode ?? 'knowledge';
  if (!['knowledge', 'evidence'].includes(retain_mode)) reasons.push('invalid_retain_mode');
  if (!endpoint || !bank_id) reasons.push('missing_configuration');
  const enabled = mode === 'auto' && reasons.length === 0;
  const config = {mode, endpoint, bank_id, scopes: ['personal'], allow_remote: raw.allow_remote === true,
    allow_write: raw.allow_write === true && retain_mode === 'knowledge', retain_mode,
    credential_service, credential_account,
    recall_timeout_ms: bounded(raw.recall_timeout_ms, 3000, 3000), recall_max_tokens: bounded(raw.recall_max_tokens, 1500, 1500),
    recall_max_items: bounded(raw.recall_max_items, 3, 3), sync_max_documents_per_day: bounded(raw.sync_max_documents_per_day, 10, 10),
    evidence_max_per_day: bounded(raw.evidence_max_per_day, 6, 6), evidence_ttl_days: bounded(raw.evidence_ttl_days, 30, 30),
    enabled};
  const fingerprint = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  return {state: enabled ? 'configured' : 'disabled', config, reasons: mode === 'off' ? ['off'] : reasons, fingerprint};
}
