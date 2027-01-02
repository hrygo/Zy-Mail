import { isAgentHandoffCaller } from '../domain/agent-handoff/cli-command-policy.js';
import { isApiMidOrThreadSpam, isKnowledgeEntrySpam, isKnowledgeSourceSpam } from '../infrastructure/sqlite/mail-query-sql.js';
import { isEmailSpam, isThreadSpam } from './agent-spam-guard.js';
import { registerDailyContextCandidates } from './daily-context-candidates.js';
import { dailyRunFingerprint, evidenceHash } from './daily-source-context.js';
import { KnowledgeError } from '../knowledge/errors.js';
import { boundedKnowledgeQuery } from '../knowledge/query-budget.js';

export function contextFingerprint(context) {
  const { fingerprint, next_refs, seal, ...body } = context;
  return evidenceHash(body);
}
export function dailyContextQuery(briefing) {
  return boundedKnowledgeQuery(briefing.emails.slice(0, 100).map(e => e.subject || '').join(' '));
}
export async function prepareDailyAnalysisContext({ briefing, principal, local, budget = {}, memoryProvider = null, signer = null, knowledgePolicy = { state: 'available', version: 0, matches: [] }, backgroundBinding = null }) {
  if (!principal?.scopes?.includes('personal') || !principal.capabilities?.includes('knowledge_read')) throw new KnowledgeError('READ_DENIED');
  const context = {
    schema_version: 1, kind: 'daily-analysis-context', pipeline: briefing.pipeline, run_id: briefing.run_id,
    run_fingerprint: dailyRunFingerprint(briefing), scope_id: 'personal', as_of: briefing.generated_at ?? null,
    tasks: [], local_knowledge: [], hindsight: [], coverage: { tasks: { state: 'complete' }, local_knowledge: { state: 'complete' }, hindsight: { state: 'disabled' } },
    knowledge_policy: knowledgePolicy,
    diagnostics: { max_bytes: budget.maxBytes ?? 16384, ...(backgroundBinding || {}) }, next_refs: {}
  };
  const pages = { run_id: briefing.run_id, run_fingerprint: context.run_fingerprint, tasks: [], local_knowledge: [] };
  const maxTasks = Math.min(budget.maxTasks ?? 12, 12), maxKnowledge = Math.min(budget.maxKnowledge ?? 6, 6);
  if (briefing.emails.length) {
    for (const [section, limit, method] of [['tasks', maxTasks, 'tasks'], ['local_knowledge', maxKnowledge, 'knowledge']]) {
      try {
        const result = await local[method]({ briefing, principal, query: dailyContextQuery(briefing) });
        pages[section] = result.items;
        context[section] = result.items.slice(0, limit);
        context.coverage[section] = {
          state: result.complete && result.items.length <= limit ? 'complete' : 'truncated',
          reason: result.reason ?? (result.items.length > limit ? 'item_budget' : null)
        };
      } catch { context.coverage[section] = { state: 'unavailable', reason: 'local_read_failed' }; }
    }
    const memoryItems = Math.min(3, maxKnowledge - context.local_knowledge.length);
    const memoryBytes = Math.max(0, context.diagnostics.max_bytes - Buffer.byteLength(JSON.stringify(context)) - 2048);
    if (memoryProvider && memoryItems > 0 && memoryBytes > 0) {
      try {
        const result = await memoryProvider.recall({ query: dailyContextQuery(briefing), briefing, principal, budget: { maxItems: memoryItems, maxBytes: memoryBytes } });
        context.hindsight = (result.items || []).filter(item => !context.local_knowledge.some(local => local.entry_id === item.entry_id)).slice(0, memoryItems);
        context.coverage.hindsight = { state: result.state ?? 'complete', reason: result.reason ?? null };
      } catch { context.coverage.hindsight = { state: 'unavailable', reason: 'recall_failed' }; }
    } else if (memoryProvider) { context.coverage.hindsight = { state: 'disabled', reason: 'no_budget' }; }
  }
  while (Buffer.byteLength(JSON.stringify(context)) + 2048 > context.diagnostics.max_bytes) {
    const section = ['hindsight', 'local_knowledge', 'tasks'].find(k => context[k].length);
    if (!section) break;
    context[section].pop(); context.coverage[section] = { state: 'truncated', reason: 'byte_budget' };
  }
  context.fingerprint = contextFingerprint(context);
  if (signer) context.seal = signer.sign('daily-context-seal-v1', {
    run_id: context.run_id, fingerprint: context.fingerprint, pages_hash: evidenceHash(pages),
    policy_hash: evidenceHash({ scopes: principal.scopes, clearance: principal.clearance ?? null })
  });
  if (signer) for (const section of ['tasks', 'local_knowledge']) if (pages[section].length > context[section].length)
    context.next_refs[section] = signer.sign('daily-context-v1', {
      run_id: briefing.run_id, section, offset: context[section].length,
      principal_id: principal.principal_id, fingerprint: context.fingerprint, pages_hash: evidenceHash(pages)
    });
  Object.defineProperty(context, 'pages', { value: pages, enumerable: false });
  return context;
}

function createDailyTaskFilter(db) {
  if (!isAgentHandoffCaller() || !db || typeof db.prepare !== 'function') {
    return null;
  }
  let lookupActionEmail = null;
  try {
    lookupActionEmail = db.prepare('SELECT email_id FROM action_items WHERE id = ? LIMIT 1');
  } catch {
    lookupActionEmail = null;
  }
  return (item) => {
    if (!item || typeof item !== 'object') return true;
    const emailId = Number(item.email_id);
    if (Number.isSafeInteger(emailId) && emailId >= 1 && isEmailSpam(db, emailId)) return false;
    if (typeof item.thread_id === 'string' && item.thread_id.trim() && isThreadSpam(db, item.thread_id)) return false;
    const actionId = Number(item.action_id);
    if (lookupActionEmail && Number.isSafeInteger(actionId) && actionId >= 1) {
      const row = lookupActionEmail.get(actionId);
      if (row && Number.isSafeInteger(Number(row.email_id)) && isEmailSpam(db, Number(row.email_id))) return false;
    }
    return true;
  };
}

function createDailyKnowledgeFilter(db) {
  if (!isAgentHandoffCaller() || !db || typeof db.prepare !== 'function') {
    return null;
  }
  return (item) => {
    if (!item || typeof item !== 'object') return true;
    const emailId = Number(item.email_id);
    if (Number.isSafeInteger(emailId) && emailId >= 1 && isEmailSpam(db, emailId)) return false;
    if (typeof item.thread_id === 'string' && item.thread_id.trim() && isThreadSpam(db, item.thread_id)) return false;
    if (typeof item.api_mid === 'string' && item.api_mid.trim() && isApiMidOrThreadSpam(db, item.api_mid)) return false;
    if (typeof item.entry_id === 'string' && item.entry_id.trim() && isKnowledgeEntrySpam(db, { entry_id: item.entry_id.trim() })) return false;
    if (typeof item.source_version_id === 'string' && item.source_version_id.trim() && isKnowledgeSourceSpam(db, { source_version_id: item.source_version_id.trim() })) return false;
    if (Array.isArray(item.citations)) {
      for (const cit of item.citations) {
        if (typeof cit?.source_version_id === 'string' && cit.source_version_id.trim()
          && isKnowledgeSourceSpam(db, { source_version_id: cit.source_version_id.trim() })) {
          return false;
        }
      }
    }
    return true;
  };
}

export function readDailyContextPage({ context, pages, input, principal, signer, briefing, db = null }) {
  verifyDailyContext({ context, pages, principal, signer, briefing });
  if (!principal?.scopes?.includes('personal') || !principal.capabilities?.includes('knowledge_read')
    || input.run_id !== context.run_id || context.run_fingerprint !== dailyRunFingerprint(briefing)
    || context.fingerprint !== contextFingerprint(context) || pages.run_id !== context.run_id
    || !['tasks', 'local_knowledge'].includes(input.section)) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  let offset = 0;
  if (input.cursor) {
    const token = signer.verify('daily-context-v1', input.cursor);
    if (token.run_id !== context.run_id || token.section !== input.section || token.principal_id !== principal.principal_id
      || token.fingerprint !== context.fingerprint || token.pages_hash !== evidenceHash(pages)) throw new KnowledgeError('INVALID_ARGUMENT');
    offset = token.offset;
  }
  const rawItems = Array.isArray(pages[input.section]) ? pages[input.section] : [];
  const isAllowed = input.section === 'tasks'
    ? createDailyTaskFilter(db)
    : createDailyKnowledgeFilter(db);
  const limit = input.section === 'tasks' ? 12 : 6;
  const items = [];
  let rawIdx = offset;
  let hasMore = false;
  if (!isAllowed) {
    items.push(...rawItems.slice(offset, offset + limit));
    rawIdx = offset + items.length;
    hasMore = rawIdx < rawItems.length;
  } else {
    while (rawIdx < rawItems.length && items.length < limit) {
      const candidate = rawItems[rawIdx];
      rawIdx += 1;
      if (isAllowed(candidate)) {
        items.push(candidate);
      }
    }
    for (let lookahead = rawIdx; lookahead < rawItems.length; lookahead += 1) {
      if (isAllowed(rawItems[lookahead])) {
        hasMore = true;
        break;
      }
    }
  }
  return {
    run_id: context.run_id, section: input.section, items, next_cursor: hasMore
      ? signer.sign('daily-context-v1', {
        run_id: context.run_id, section: input.section, offset: rawIdx, principal_id: principal.principal_id,
        fingerprint: context.fingerprint, pages_hash: evidenceHash(pages)
      }) : null, coverage: context.coverage[input.section]
  };
}

export function verifyDailyContext({ context, pages, principal, signer, briefing }) {
  const seal = signer.verify('daily-context-seal-v1', context.seal);
  if (context.run_id !== briefing.run_id || context.run_fingerprint !== dailyRunFingerprint(briefing)
    || context.fingerprint !== contextFingerprint(context) || seal.fingerprint !== context.fingerprint || seal.run_id !== context.run_id
    || seal.pages_hash !== evidenceHash(pages) || seal.policy_hash !== evidenceHash({ scopes: principal.scopes, clearance: principal.clearance ?? null }))
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  registerDailyContextCandidates(context, pages);
  return context;
}
