import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { assertContract } from '../contracts/index.js';
import { isAgentHandoffCaller } from '../domain/agent-handoff/cli-command-policy.js';
import { isKnowledgeEntrySpam, isKnowledgeSourceSpam } from '../infrastructure/sqlite/mail-query-sql.js';
import { isEmailSpam, isThreadSpam, nonSpamEmailSqlPredicate } from './agent-spam-guard.js';
import { buildAnalysisScaffold, buildDailyAnalysisPack, assertDailyAnalysisPack } from './daily-analysis-pack.js';
import { DAILY_WORKFLOW_PREVIEW_CHARS, planDailyAnalysisShards, planDailyRunShards } from './daily-analysis-shards.js';
import { verifyDailyContext } from './daily-analysis-context.js';
import { dailyRunFingerprint, issueDailySourceContext } from './daily-source-context.js';

const CURSOR_DOMAIN = 'daily-input-page-v1';
const CURSOR_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BYTES = 16384;
const MAX_BYTES = 65536;
// A handoff page carries the whole record set for one mail each; 16 KiB splits
// 15 mails into four round-trips. 32 KiB keeps each page under the host's
// 10,000-token tool-output limit while halving the page count.
const SECTION_DEFAULT_MAX_BYTES = Object.freeze({ content: DEFAULT_MAX_BYTES, evidence: DEFAULT_MAX_BYTES, handoff: 32768 });
const PROJECTIONS = Object.freeze(['full', 'compact']);
// The compact projection trades body fidelity for a single deliverable page: a
// recipient list costs about a quarter of the payload while analysis only needs
// its size and whether the local account is a direct recipient.
const COMPACT_TEXT_CHARS = DAILY_WORKFLOW_PREVIEW_CHARS;
const COMPACT_RECIPIENT_PREVIEW = 3;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function mismatch() {
  fail('ANALYSIS_INPUT_MISMATCH', 'Daily analysis files or committed run identity do not match');
}

function readSnapshot(path) {
  try {
    const bytes = readFileSync(path);
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      hash: createHash('sha256').update(bytes).digest('hex') };
  } catch {
    mismatch();
  }
}

export function isValidDailyReportDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function projectPlan(plan) {
  return { ...plan, shards: plan.shards.map(shard => ({
    ...shard, parts: shard.parts.map(({ text, ...part }) => part),
  })) };
}

function withoutAttachmentRefs(email) {
  return { ...email, attachments: email.attachments.map(({ source_ref, ...attachment }) => attachment) };
}

function recipientAddresses(list, fallback) {
  if (Array.isArray(list) && list.length) {
    return list.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
  }
  if (typeof fallback === 'string' && fallback.trim()) {
    return fallback.split(',').map(value => value.trim()).filter(Boolean);
  }
  return [];
}

function bareAddress(value) {
  const text = String(value ?? '').trim();
  const match = /<([^<>]+)>/.exec(text);
  return (match ? match[1] : text).trim().toLowerCase();
}

/**
 * Replace a recipient list with what analysis actually uses: its size, a bounded
 * preview and whether this installation is a direct recipient. The original
 * arrays are never returned by the handoff section, so no address is lost from
 * the caller's perspective — it was never sent.
 */
function compactRecipients(list, fallback, account) {
  const addresses = recipientAddresses(list, fallback);
  const self = bareAddress(account);
  return {
    count: addresses.length,
    preview: addresses.slice(0, COMPACT_RECIPIENT_PREVIEW),
    principal: Boolean(self) && addresses.some(value => bareAddress(value) === self),
  };
}

// Identity and classification travel unchanged; only the three measured fields
// are projected. `text_truncated` stays a truth claim about completeness, so an
// upstream level-based slice keeps it true even when this step copies the text.
function compactEmailFields({ to_list, cc_list, fields, account }) {
  const { to, cc, text, text_truncated: upstreamTruncated, attachments, ...rest } = fields;
  const chars = Array.from(text ?? '');
  const truncated = chars.length > COMPACT_TEXT_CHARS;
  const previewEnd = Math.min(chars.length, COMPACT_TEXT_CHARS);
  const incomplete = truncated || upstreamTruncated === true;
  const toProjection = compactRecipients(to_list, to, account);
  const ccProjection = compactRecipients(cc_list, cc, account);
  return {
    ...rest,
    text: truncated ? chars.slice(0, COMPACT_TEXT_CHARS).join('') : (text ?? ''),
    text_chars: chars.length,
    text_truncated: incomplete,
    preview_start: 0,
    preview_end: previewEnd,
    next_offset: incomplete ? previewEnd : null,
    to_count: toProjection.count,
    cc_count: ccProjection.count,
    principal_in_to: toProjection.principal,
    to_preview: toProjection.preview,
    cc_preview: ccProjection.preview,
    // Availability and read mode are two short strings the SOP needs to decide
    // what is readable; dropping them would turn a decision into a failed read.
    attachments: attachments.map(({ attachment_id, filename, mime_type, media_type, size, availability, read_mode }) => ({
      attachment_id, filename, mime_type: mime_type ?? media_type ?? null, size,
      availability: availability ?? null, read_mode: read_mode ?? null,
    })),
  };
}

function handoffRecords({ emails, context, plan, projection = 'full', accountNamespace = '' }) {
  const header = {
    kind: 'header',
    analysis_plan: { state: plan.state, required_shards: plan.required_shards, max_chars: plan.max_chars },
    context: context && {
      tasks: context.tasks, local_knowledge: context.local_knowledge,
      hindsight: context.hindsight, coverage: context.coverage,
      knowledge_policy: context.knowledge_policy, next_refs: context.next_refs,
    },
  };
  return [header, ...emails.map((email, index) => {
    const { db_id, api_mid, to_list, cc_list, has_attachment, attachment_names, ...fields } = email;
    if (projection === 'compact') {
      return { kind: 'email', index, email: compactEmailFields({ to_list, cc_list, fields, account: accountNamespace }) };
    }
    return { kind: 'email', index, email: {
      ...fields,
      to: to_list?.join(', ') || fields.to,
      cc: cc_list?.join(', ') || fields.cc,
      attachments: fields.attachments.map(({ source_ref, email_id, remote_id, read_ranges, ...attachment }) => attachment),
    } };
  })];
}

export function projectCompactDailyEmail(email, account = '') {
  const { db_id, api_mid, message_id, to_list, cc_list, has_attachment, attachment_names, ...fields } = email;
  return compactEmailFields({ to_list, cc_list, fields, account });
}

function checkPack({ db, briefing, pack, scaffold, context, pages, principal, signer, accountNamespace, requireLiveEvidence, allowLegacyOversizedPlan }) {
  try {
    assertContract('briefing-v2', briefing);
    assertDailyAnalysisPack(pack, briefing);
    const expected = buildDailyAnalysisPack(briefing);
    for (const [key, value] of Object.entries(expected)) {
      if (key === 'emails') continue;
      if (!isDeepStrictEqual(pack[key], value)) mismatch();
    }
    const withoutRefs = pack.emails.map(email => ({
      ...email, attachments: email.attachments.map(attachment => ({ ...attachment, source_ref: null })),
    }));
    if (!isDeepStrictEqual(withoutRefs, expected.emails)) mismatch();
    const identities = briefing.emails.map(email => email.mail_index);
    if (new Set(identities).size !== identities.length) mismatch();

    const expectedScaffold = buildAnalysisScaffold(briefing);
    if (context) {
      verifyDailyContext({ context, pages, principal, signer, briefing });
      if (pack.context_fingerprint !== context.fingerprint) mismatch();
      if (expectedScaffold.schema_version === 2) expectedScaffold.context_fingerprint = context.fingerprint;
    } else if (briefing.emails.length && (pack.context_fingerprint || expectedScaffold.schema_version === 2)) {
      mismatch();
    }
    if (!isDeepStrictEqual(scaffold, expectedScaffold)) mismatch();

    if (requireLiveEvidence && pack.evidence_refs !== undefined) {
      const loadEmail = db.prepare('SELECT * FROM emails WHERE api_mid = ?');
      const statement = issueDailySourceContext({
        briefing, accountNamespace, signer,
        loadEmail: apiMid => loadEmail.get(apiMid),
      });
      if (pack.run_fingerprint !== statement.run_fingerprint
        || !isDeepStrictEqual(pack.evidence_refs, statement.items)) mismatch();
      const attachmentRefs = new Map(statement.items.filter(item => item.attachment_id)
        .map(item => [item.attachment_id, item.source_ref]));
      for (const email of pack.emails) for (const attachment of email.attachments) {
        const reference = attachmentRefs.get(attachment.attachment_id) ?? null;
        if (!isDeepStrictEqual(attachment.source_ref, reference)) mismatch();
      }
    } else if (requireLiveEvidence && briefing.emails.length && pack.schema_version === 2) {
      mismatch();
    }
    const plan = planDailyRunShards(pack);
    if (pack.analysis_plan && !isDeepStrictEqual(pack.analysis_plan, plan)) {
      if (!allowLegacyOversizedPlan) mismatch();
      const legacy = planDailyAnalysisShards({ pack });
      if (legacy.state !== 'too_large' || !isDeepStrictEqual(pack.analysis_plan, legacy)) mismatch();
    }
    if (!pack.analysis_plan && pack.schema_version === 2) mismatch();
    return plan;
  } catch (error) {
    if (error?.code === 'ANALYSIS_INPUT_MISMATCH') throw error;
    mismatch();
  }
}

function filterDailyAnalysisForAgentHandoff({ db, briefing, pack, scaffold, context, plan, fingerprint }) {
  if (!isAgentHandoffCaller() || !db || typeof db.prepare !== 'function' || !Array.isArray(briefing?.emails)) {
    return { briefing, pack, scaffold, context, plan, fingerprint };
  }

  const lookupById = db.prepare('SELECT id, thread_id FROM emails WHERE id = ? LIMIT 1');
  const lookupByMessageId = db.prepare('SELECT id, thread_id FROM emails WHERE message_id = ? LIMIT 1');
  const lookupByApiMid = db.prepare('SELECT id, thread_id FROM emails WHERE api_mid = ? LIMIT 1');
  const lookupActionEmail = db.prepare('SELECT email_id FROM action_items WHERE id = ? LIMIT 1');
  const lookupThreadSpamEmails = db.prepare(`
    SELECT id, message_id, api_mid, subject, from_addr, from_name, date
    FROM emails e
    WHERE e.thread_id = ?
      AND NOT (${nonSpamEmailSqlPredicate('e')})
  `);
  const lookupThreadCleanEmails = db.prepare(`
    SELECT id, message_id, api_mid, subject, from_addr, from_name, date
    FROM emails e
    WHERE e.thread_id = ?
      AND ${nonSpamEmailSqlPredicate('e')}
  `);

  const spamIndices = new Set();
  const spamEmailIds = new Set();
  const spamThreadIds = new Set();
  const spamMessageIds = new Set();
  const spamApiMids = new Set();
  const spamAttachmentIds = new Set();

  for (let index = 0; index < briefing.emails.length; index += 1) {
    const email = briefing.emails[index];
    let emailId = email?.db_id ?? email?.mail_index ?? email?.id ?? null;
    let threadId = typeof email?.thread_id === 'string' && email.thread_id.trim()
      ? email.thread_id.trim()
      : null;
    if (Number.isSafeInteger(emailId) && emailId >= 1 && !threadId) {
      const row = lookupById.get(emailId);
      if (typeof row?.thread_id === 'string' && row.thread_id.trim()) threadId = row.thread_id.trim();
    }
    if ((!Number.isSafeInteger(emailId) || emailId < 1 || !threadId) && typeof email?.message_id === 'string' && email.message_id) {
      const row = lookupByMessageId.get(email.message_id);
      if (row) {
        if ((!Number.isSafeInteger(emailId) || emailId < 1) && Number.isSafeInteger(Number(row.id))) emailId = Number(row.id);
        if (!threadId && typeof row.thread_id === 'string' && row.thread_id.trim()) threadId = row.thread_id.trim();
      }
    }
    if ((!Number.isSafeInteger(emailId) || emailId < 1 || !threadId) && typeof email?.api_mid === 'string' && email.api_mid) {
      const row = lookupByApiMid.get(email.api_mid);
      if (row) {
        if ((!Number.isSafeInteger(emailId) || emailId < 1) && Number.isSafeInteger(Number(row.id))) emailId = Number(row.id);
        if (!threadId && typeof row.thread_id === 'string' && row.thread_id.trim()) threadId = row.thread_id.trim();
      }
    }
    const emailHit = Number.isSafeInteger(emailId) && emailId >= 1 && isEmailSpam(db, emailId);
    const threadHit = Boolean(threadId && isThreadSpam(db, threadId));
    if (emailHit || threadHit) {
      spamIndices.add(index);
      if (Number.isSafeInteger(emailId) && emailId >= 1) spamEmailIds.add(emailId);
      if (threadHit && threadId) spamThreadIds.add(threadId);
      if (typeof email?.message_id === 'string' && email.message_id) spamMessageIds.add(email.message_id);
      if (typeof email?.api_mid === 'string' && email.api_mid) spamApiMids.add(email.api_mid);
      for (const att of email?.attachments ?? []) {
        if (att?.attachment_id !== undefined && att?.attachment_id !== null) {
          spamAttachmentIds.add(att.attachment_id);
        }
      }
    }
  }

  const isEmailOrThreadRefSpam = (obj) => {
    if (!obj || typeof obj !== 'object') return false;
    const rawId = obj.email_id ?? obj.db_id ?? obj.mail_index ?? obj.id;
    const numericId = Number(rawId);
    if (Number.isSafeInteger(numericId) && numericId >= 1) {
      if (spamEmailIds.has(numericId) || isEmailSpam(db, numericId)) return true;
    }
    if (typeof obj.thread_id === 'string' && obj.thread_id.trim()) {
      const tid = obj.thread_id.trim();
      if (spamThreadIds.has(tid) || isThreadSpam(db, tid)) return true;
    }
    if (typeof obj.api_mid === 'string' && obj.api_mid.trim()) {
      if (spamApiMids.has(obj.api_mid)) return true;
      const row = lookupByApiMid.get(obj.api_mid.trim());
      if (row) {
        if (isEmailSpam(db, Number(row.id))) return true;
        if (row.thread_id && isThreadSpam(db, row.thread_id)) return true;
      }
    }
    if (typeof obj.message_id === 'string' && obj.message_id.trim()) {
      if (spamMessageIds.has(obj.message_id)) return true;
      const row = lookupByMessageId.get(obj.message_id.trim());
      if (row) {
        if (isEmailSpam(db, Number(row.id))) return true;
        if (row.thread_id && isThreadSpam(db, row.thread_id)) return true;
      }
    }
    return false;
  };

  const isKnowledgeItemSpam = (item) => {
    if (!item || typeof item !== 'object') return false;
    if (isEmailOrThreadRefSpam(item)) return true;
    if (typeof item.entry_id === 'string' && item.entry_id.trim()) {
      if (isKnowledgeEntrySpam(db, { entry_id: item.entry_id.trim() })) return true;
    }
    if (typeof item.source_version_id === 'string' && item.source_version_id.trim()) {
      if (isKnowledgeSourceSpam(db, { source_version_id: item.source_version_id.trim() })) return true;
    }
    if (Array.isArray(item.citations)) {
      for (const cit of item.citations) {
        if (typeof cit?.source_version_id === 'string' && cit.source_version_id.trim()) {
          if (isKnowledgeSourceSpam(db, { source_version_id: cit.source_version_id.trim() })) return true;
        }
      }
    }
    return false;
  };

  const isTaskItemSpam = (item) => {
    if (!item || typeof item !== 'object') return false;
    if (isEmailOrThreadRefSpam(item)) return true;
    const actionId = Number(item.action_id);
    if (Number.isSafeInteger(actionId) && actionId >= 1) {
      try {
        const row = lookupActionEmail.get(actionId);
        if (row && Number.isSafeInteger(Number(row.email_id)) && isEmailSpam(db, Number(row.email_id))) {
          return true;
        }
      } catch {
        // Minimal test schemas without action_items can ignore lookup.
      }
    }
    return false;
  };

  const isPolicyMatchSpam = (match) => {
    if (!match || typeof match !== 'object') return false;
    if (typeof match.ref_id === 'string') {
      const mailMatch = /^mail:(\d+)$/u.exec(match.ref_id.trim());
      if (mailMatch) {
        const id = Number(mailMatch[1]);
        if (spamEmailIds.has(id) || isEmailSpam(db, id)) return true;
      }
    }
    return isEmailOrThreadRefSpam(match);
  };

  const peerMatchesRow = (peer, row) => {
    if (!peer || !row) return false;
    const peerId = Number(peer.email_id ?? peer.db_id ?? peer.id);
    if (Number.isSafeInteger(peerId) && peerId >= 1 && peerId === Number(row.id)) return true;
    if (peer.message_id && row.message_id && peer.message_id === row.message_id) return true;
    if (peer.api_mid && row.api_mid && peer.api_mid === row.api_mid) return true;
    if (typeof peer.subject === 'string' && typeof row.subject === 'string' && peer.subject === row.subject) {
      if (peer.date && row.date && peer.date === row.date) return true;
      if (peer.from && row.from_addr && String(peer.from).toLowerCase().includes(String(row.from_addr).toLowerCase())) {
        return true;
      }
      if (!peer.date && !peer.from) return true;
    }
    return false;
  };

  const threadPeersCache = new Map();
  const getThreadRows = (threadId) => {
    if (threadPeersCache.has(threadId)) return threadPeersCache.get(threadId);
    const entry = {
      hasSpam: isThreadSpam(db, threadId),
      spamRows: [],
      cleanRows: [],
    };
    if (entry.hasSpam) {
      entry.spamRows = lookupThreadSpamEmails.all(threadId);
      entry.cleanRows = lookupThreadCleanEmails.all(threadId);
    }
    threadPeersCache.set(threadId, entry);
    return entry;
  };

  let peersRemoved = 0;
  const sanitizeEmailPeers = (email) => {
    if (!email || !Array.isArray(email.thread_peers) || email.thread_peers.length === 0) {
      return email;
    }
    const threadInfo = typeof email.thread_id === 'string' && email.thread_id.trim()
      ? getThreadRows(email.thread_id.trim())
      : null;
    const keptPeers = email.thread_peers.filter((peer) => {
      if (isEmailOrThreadRefSpam(peer)) return false;
      if (threadInfo?.hasSpam) {
        if (threadInfo.spamRows.some((row) => peerMatchesRow(peer, row))) return false;
        if (!threadInfo.cleanRows.some((row) => peerMatchesRow(peer, row))) return false;
      }
      return true;
    });
    if (keptPeers.length === email.thread_peers.length) return email;
    peersRemoved += email.thread_peers.length - keptPeers.length;
    return { ...email, thread_peers: keptPeers };
  };

  const filteredBriefingEmails = briefing.emails
    .filter((_, index) => !spamIndices.has(index))
    .map(sanitizeEmailPeers);
  const filteredPackEmails = Array.isArray(pack?.emails)
    ? pack.emails.filter((_, index) => !spamIndices.has(index)).map(sanitizeEmailPeers)
    : [];
  const counts = { total: filteredPackEmails.length, p0: 0, p1: 0, p2: 0 };
  for (const email of filteredPackEmails) {
    const level = String(email?.level || 'P2').toLowerCase();
    if (Object.hasOwn(counts, level) && level !== 'total') counts[level] += 1;
  }

  let evidenceRemoved = 0;
  const filteredEvidenceRefs = Array.isArray(pack?.evidence_refs)
    ? pack.evidence_refs.filter((ref) => {
      if (ref?.message_id && spamMessageIds.has(ref.message_id)) { evidenceRemoved += 1; return false; }
      if (ref?.attachment_id !== undefined && ref?.attachment_id !== null && spamAttachmentIds.has(ref.attachment_id)) { evidenceRemoved += 1; return false; }
      if (isEmailOrThreadRefSpam(ref)) { evidenceRemoved += 1; return false; }
      return true;
    })
    : undefined;

  let threadsRemoved = 0;
  const filteredThreads = Array.isArray(pack?.threads)
    ? pack.threads.filter((thread) => {
      if (thread?.thread_id && isThreadSpam(db, thread.thread_id)) {
        threadsRemoved += 1;
        return false;
      }
      return true;
    })
    : pack?.threads;

  let contextChanged = false;
  let filteredContext = context;
  if (context && typeof context === 'object') {
    let nextTasks = context.tasks;
    if (Array.isArray(context.tasks)) {
      const kept = context.tasks.filter((item) => !isTaskItemSpam(item));
      if (kept.length !== context.tasks.length) {
        nextTasks = kept;
        contextChanged = true;
      }
    } else if (Array.isArray(context.tasks?.items)) {
      const kept = context.tasks.items.filter((item) => !isTaskItemSpam(item));
      if (kept.length !== context.tasks.items.length) {
        nextTasks = { ...context.tasks, items: kept };
        contextChanged = true;
      }
    }

    let nextKnowledgePolicy = context.knowledge_policy;
    if (Array.isArray(context.knowledge_policy?.matches)) {
      const keptMatches = context.knowledge_policy.matches.filter((match) => !isPolicyMatchSpam(match));
      if (keptMatches.length !== context.knowledge_policy.matches.length) {
        nextKnowledgePolicy = { ...context.knowledge_policy, matches: keptMatches };
        contextChanged = true;
      }
    }

    let nextLocalKnowledge = context.local_knowledge;
    if (Array.isArray(context.local_knowledge)) {
      const kept = context.local_knowledge.filter((item) => !isKnowledgeItemSpam(item));
      if (kept.length !== context.local_knowledge.length) {
        nextLocalKnowledge = kept;
        contextChanged = true;
      }
    } else if (Array.isArray(context.local_knowledge?.items)) {
      const kept = context.local_knowledge.items.filter((item) => !isKnowledgeItemSpam(item));
      if (kept.length !== context.local_knowledge.items.length) {
        nextLocalKnowledge = { ...context.local_knowledge, items: kept };
        contextChanged = true;
      }
    }

    let nextHindsight = context.hindsight;
    if (Array.isArray(context.hindsight)) {
      const kept = context.hindsight.filter((item) => !isKnowledgeItemSpam(item));
      if (kept.length !== context.hindsight.length) {
        nextHindsight = kept;
        contextChanged = true;
      }
    } else if (Array.isArray(context.hindsight?.items)) {
      const kept = context.hindsight.items.filter((item) => !isKnowledgeItemSpam(item));
      if (kept.length !== context.hindsight.items.length) {
        nextHindsight = { ...context.hindsight, items: kept };
        contextChanged = true;
      }
    }

    if (contextChanged) {
      filteredContext = {
        ...context,
        tasks: nextTasks,
        ...(nextKnowledgePolicy !== context.knowledge_policy ? { knowledge_policy: nextKnowledgePolicy } : {}),
        ...(nextLocalKnowledge !== context.local_knowledge ? { local_knowledge: nextLocalKnowledge } : {}),
        ...(nextHindsight !== context.hindsight ? { hindsight: nextHindsight } : {}),
      };
    }
  }

  const didFilter = spamIndices.size > 0 || peersRemoved > 0 || evidenceRemoved > 0 || threadsRemoved > 0 || contextChanged;
  if (!didFilter) {
    return { briefing, pack, scaffold, context, plan, fingerprint };
  }

  const filteredBriefing = {
    ...briefing,
    emails: filteredBriefingEmails,
    ...(briefing.meta ? { meta: { ...briefing.meta, total: filteredBriefingEmails.length } } : {}),
  };
  const filteredPack = {
    ...pack,
    counts,
    emails: filteredPackEmails,
    ...(filteredThreads !== undefined ? { threads: filteredThreads } : {}),
    ...(filteredEvidenceRefs !== undefined ? { evidence_refs: filteredEvidenceRefs } : {}),
  };
  const filteredScaffold = {
    ...scaffold,
    counts,
    messages: Array.isArray(scaffold?.messages)
      ? scaffold.messages.filter((_, index) => !spamIndices.has(index))
      : [],
  };
  const filteredPlan = planDailyRunShards(filteredPack);
  const filteredFingerprint = `sha256:${createHash('sha256').update(JSON.stringify({
    base: fingerprint,
    excluded_spam_email_ids: [...spamEmailIds].sort((a, b) => a - b),
    excluded_spam_thread_ids: [...spamThreadIds].sort(),
    peers_removed: peersRemoved,
    evidence_removed: evidenceRemoved,
    threads_removed: threadsRemoved,
    context_changed: contextChanged,
    filtered_tasks_count: Array.isArray(filteredContext?.tasks)
      ? filteredContext.tasks.length
      : (Array.isArray(filteredContext?.tasks?.items) ? filteredContext.tasks.items.length : null),
    filtered_policy_matches_count: Array.isArray(filteredContext?.knowledge_policy?.matches)
      ? filteredContext.knowledge_policy.matches.length
      : null,
    filtered_local_knowledge_count: Array.isArray(filteredContext?.local_knowledge)
      ? filteredContext.local_knowledge.length
      : (Array.isArray(filteredContext?.local_knowledge?.items) ? filteredContext.local_knowledge.items.length : null),
    filtered_hindsight_count: Array.isArray(filteredContext?.hindsight)
      ? filteredContext.hindsight.length
      : (Array.isArray(filteredContext?.hindsight?.items) ? filteredContext.hindsight.items.length : null),
  })).digest('hex')}`;

  return {
    briefing: filteredBriefing,
    pack: filteredPack,
    scaffold: filteredScaffold,
    context: filteredContext,
    plan: filteredPlan,
    fingerprint: filteredFingerprint,
  };
}

/**
 * Read a committed run as a byte-bounded sequence of JSON record fragments.
 * The caller supplies the envelope measurement so the budget includes the
 * exact CLI result, cursor and trailing newline, not just its data field.
 */
export function readDailyAnalysisInput({ db, input, principal, signer, runContext, runtimePaths, measure, clock = Date.now }) {
  const section = input.section ?? 'content';
  const projection = input.projection ?? 'full';
  const maxBytes = input.max_bytes ?? SECTION_DEFAULT_MAX_BYTES[section] ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512 || maxBytes > MAX_BYTES
    || !['content', 'evidence', 'handoff'].includes(section)
    || !PROJECTIONS.includes(projection) || typeof measure !== 'function') {
    fail('INVALID_ARGUMENT', 'Invalid daily analysis read request');
  }
  // A projection only exists for whole handoff records: content and evidence
  // pages are already fragment or reference streams with their own contracts.
  if (projection === 'compact' && section !== 'handoff') {
    fail('INVALID_ARGUMENT', 'The compact projection is only available for the handoff section');
  }
  if (!principal?.principal_id || !principal.scopes?.includes('personal')
    || !principal.capabilities?.includes('knowledge_read') || !isValidDailyReportDate(input.report_date)) {
    fail('INVALID_ARGUMENT', 'A valid report date and local principal are required');
  }

  const loaded = loadVerifiedDailyAnalysisInput({ db, input, principal, signer, runContext, runtimePaths });
  const { briefing, pack, scaffold, context, plan, fingerprint } =
    filterDailyAnalysisForAgentHandoff({ db, ...loaded });

  return pageDailyAnalysisInput({ input, principal, signer, measure, clock, section, projection,
    maxBytes, briefing, pack, scaffold, context, plan, fingerprint, runContext });
}

export function loadVerifiedDailyAnalysisInput({ db, input, principal, signer, runContext, runtimePaths, requireLiveEvidence = true, allowLegacyOversizedPlan = false }) {
  const briefingFile = readSnapshot(runtimePaths.agentBrief);
  const inputFile = readSnapshot(runtimePaths.analysisInput);
  const scaffoldFile = readSnapshot(runtimePaths.analysisScaffold);
  const briefing = briefingFile.value, pack = inputFile.value, scaffold = scaffoldFile.value;
  if (!briefing || typeof briefing !== 'object' || Array.isArray(briefing)
    || !pack || typeof pack !== 'object' || Array.isArray(pack)
    || !scaffold || typeof scaffold !== 'object' || Array.isArray(scaffold)) mismatch();
  const run = db.prepare('SELECT run_id,pipeline,start_index,end_index,input_count,status FROM pipeline_runs WHERE run_id=?').get(input.run_id);
  const committed = db.prepare("SELECT committed_index,last_run_id FROM pipeline_cursors WHERE pipeline='daily'").get();
  if (!run || run.pipeline !== 'daily' || !['ready', 'completed'].includes(run.status)
    || !committed || committed.committed_index < run.end_index
    || briefing.run_id !== input.run_id || briefing.pipeline !== 'daily'
    || briefing.meta?.date !== input.report_date || !isDeepStrictEqual(briefing, runContext?.briefing)
    || briefing.cursor?.committed !== true || briefing.cursor.start_exclusive !== run.start_index
    || briefing.cursor.end_inclusive !== run.end_index || !Array.isArray(briefing.emails)
    || briefing.emails.length !== run.input_count
    || (briefing.meta?.total !== undefined && briefing.meta.total !== run.input_count)) mismatch();

  if (Object.hasOwn(pack, 'context_fingerprint')
    && (typeof pack.context_fingerprint !== 'string' || !pack.context_fingerprint)) mismatch();
  const contextFile = pack.context_fingerprint ? readSnapshot(runtimePaths.analysisContext) : null;
  const pagesFile = pack.context_fingerprint ? readSnapshot(runtimePaths.analysisContextPages) : null;
  const context = contextFile?.value ?? null, pages = pagesFile?.value ?? null;
  const plan = checkPack({ db, briefing, pack, scaffold, context, pages, principal, signer,
    accountNamespace: runContext.accountNamespace ?? '', requireLiveEvidence, allowLegacyOversizedPlan });
  if (pack.run_fingerprint && pack.run_fingerprint !== dailyRunFingerprint(briefing)) mismatch();
  const fingerprint = `sha256:${createHash('sha256').update(JSON.stringify({
    briefing: briefingFile.hash, input: inputFile.hash, scaffold: scaffoldFile.hash,
    context: contextFile?.hash ?? null, pages: pagesFile?.hash ?? null, run, committed,
  })).digest('hex')}`;
  return { briefing, pack, scaffold, context, pages, plan, fingerprint };
}

function pageDailyAnalysisInput({ input, principal, signer, measure, clock, section, projection,
  maxBytes, briefing, pack, scaffold, context, plan, fingerprint, runContext }) {
  let recordIndex = 0, offset = 0, expiresAt = Number(clock()) + CURSOR_LIFETIME_MS;
  if (input.cursor) {
    const token = signer.verify(CURSOR_DOMAIN, input.cursor);
    if (!token || typeof token !== 'object' || Array.isArray(token)) {
      fail('INVALID_ARGUMENT', 'Invalid daily analysis cursor');
    }
    if (!Number.isSafeInteger(token.expires_at) || token.expires_at <= Number(clock())) {
      fail('CURSOR_EXPIRED', 'Daily analysis cursor has expired');
    }
    if (token.run_id !== input.run_id || token.report_date !== input.report_date
      || token.section !== section || token.principal_id !== principal.principal_id || token.fingerprint !== fingerprint) {
      fail('CURSOR_STALE', 'Daily analysis cursor no longer matches this run or snapshot');
    }
    recordIndex = token.record_index;
    offset = token.offset;
    expiresAt = token.expires_at;
  }

  const { emails, evidence_refs: evidenceRefs = [], analysis_plan: ignoredPlan, ...inputHeader } = pack;
  let records = [];
  if (briefing.emails.length) {
    if (section === 'handoff' && (plan.state !== 'single' || scaffold.schema_version !== 2)) {
      fail('ANALYSIS_HANDOFF_REQUIRES_CONTENT', 'Use the content section for this analysis plan or contract');
    }
    if (section === 'handoff') records = handoffRecords({ emails, context, plan, projection,
      accountNamespace: runContext?.accountNamespace ?? '' });
    else if (section === 'evidence') records = evidenceRefs.map((evidence, index) => ({ kind: 'evidence', index, evidence }));
    else records = [
      { kind: 'header', analysis_input: { ...inputHeader, analysis_plan: projectPlan(plan) },
        analysis_scaffold: { ...scaffold, messages: [] }, analysis_context: context },
      ...emails.map((email, index) => ({ kind: 'email', index,
        email: withoutAttachmentRefs(email), scaffold_message: scaffold.messages[index] })),
    ];
  }
  if (!Number.isSafeInteger(recordIndex) || !Number.isSafeInteger(offset) || recordIndex < 0 || offset < 0
    || (records.length === 0 ? recordIndex !== 0 || offset !== 0 : recordIndex >= records.length)) {
    fail('CURSOR_STALE', 'Daily analysis cursor position is invalid');
  }
  const summary = input.cursor ? null : {
    pipeline: briefing.pipeline, report_date: input.report_date, cursor: briefing.cursor, counts: pack.counts,
    empty: briefing.emails.length === 0,
    context_fingerprint: context?.fingerprint ?? null, analysis_plan: plan.state,
    evidence_ref_count: evidenceRefs.length, identities_verified: true,
    ...(projection === 'compact' ? { projection } : {}),
  };
  const makeData = (fragments, nextIndex, nextOffset, cursorOverride = undefined) => {
    const hasMore = nextIndex < records.length;
    const nextCursor = !hasMore ? null
      : cursorOverride !== undefined ? cursorOverride
      : signer.sign(CURSOR_DOMAIN, { run_id: input.run_id, report_date: input.report_date,
        section, principal_id: principal.principal_id, fingerprint, record_index: nextIndex, offset: nextOffset,
        expires_at: expiresAt });
    return { run_id: input.run_id, report_date: input.report_date, section, fingerprint, max_bytes: maxBytes,
      ...(projection === 'compact' ? { projection } : {}),
      total_records: records.length, summary, ...(section === 'handoff' ? { records: fragments } : { fragments }),
      has_more: hasMore, next_cursor: nextCursor };
  };
  let fragments = [], result = makeData([], recordIndex, offset);
  if (records.length === 0) {
    if (measure(result) > maxBytes) fail('PAGE_BUDGET_TOO_SMALL', 'Byte budget cannot hold the required result envelope');
    return result;
  }
  if (section === 'handoff') {
    if (offset !== 0) fail('CURSOR_STALE', 'Daily analysis handoff cursor position is invalid');
    for (let index = recordIndex; index < records.length; index += 1) {
      const page = makeData([...result.records, records[index]], index + 1, 0);
      if (measure(page) > maxBytes) {
        if (!result.records.length) fail('PAGE_BUDGET_TOO_SMALL', 'Increase max_bytes or use the content section');
        break;
      }
      result = page;
    }
    return result;
  }
  const probeCursor = signer.sign(CURSOR_DOMAIN, { run_id: input.run_id, report_date: input.report_date,
    section, principal_id: principal.principal_id, fingerprint, record_index: records.length, offset: 999999,
    expires_at: expiresAt });
  while (recordIndex < records.length) {
    const chars = Array.from(JSON.stringify(records[recordIndex]));
    if (offset >= chars.length) fail('CURSOR_STALE', 'Daily analysis cursor position is invalid');
    const buildFragment = (length, cursorOverride = undefined) => {
      const end = offset + length, complete = end === chars.length;
      const fragment = { record_index: recordIndex, kind: records[recordIndex].kind, start: offset, end,
        total_chars: chars.length, complete, json: chars.slice(offset, end).join('') };
      const nextIndex = complete ? recordIndex + 1 : recordIndex, nextOffset = complete ? 0 : end;
      return { fragment, nextIndex, nextOffset, data: makeData([...fragments, fragment], nextIndex, nextOffset, cursorOverride) };
    };
    const remaining = chars.length - offset;
    let chosen = remaining <= maxBytes ? buildFragment(remaining) : null;
    if (!chosen || measure(chosen.data) > maxBytes) {
      chosen = null;
      let lo = 1, hi = Math.min(chars.length - offset - 1, maxBytes), bestLen = 0;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (measure(buildFragment(mid, probeCursor).data) <= maxBytes) { bestLen = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      while (bestLen > 0) {
        const trial = buildFragment(bestLen);
        if (measure(trial.data) <= maxBytes) { chosen = trial; break; }
        bestLen -= 1;
      }
    }
    if (!chosen) {
      if (!fragments.length) fail('PAGE_BUDGET_TOO_SMALL', 'Byte budget cannot hold the required page and cursor');
      return result;
    }
    fragments = [...fragments, chosen.fragment];
    result = chosen.data;
    recordIndex = chosen.nextIndex;
    offset = chosen.nextOffset;
    if (!chosen.fragment.complete) break;
  }
  return result;
}
