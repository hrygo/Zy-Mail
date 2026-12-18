import { createHash } from 'node:crypto';

import { assertContract } from '../contracts/index.js';

/**
 * Coordinator-side shape rules and programmatic pre-processing for the compact
 * daily protocol.
 *
 * Mechanical work stays in code before the model sees the packet: attachment
 * eligibility, priority triage, thread/subject grouping, deadline conflict
 * detection and context-bounded map-reduce batching. The decision is the only
 * model-authored object; defaults (levels, counts, ordering, routine knowledge
 * assessment) are filled deterministically here before the existing seal.
 */

export const SEMANTIC_PACKET_CONTRACT = 'daily-semantic-packet-v1';
export const SEMANTIC_DECISION_CONTRACT = 'daily-semantic-decision-v1';
// Bump whenever packet preprocessing or cache interpretation changes so an
// in-flight run cannot keep serving a cached packet shaped by older rules.
export const SEMANTIC_PACKET_VERSION = 2;
export const COORDINATE_LIMITS = Object.freeze({
  defaultPacketBytes: 32768,
  maxPacketBytes: 65536,
  evidenceItemsPerRound: 12,
  evidenceRounds: 2,
  evidenceResponseBytes: 65536,
  evidenceChars: 8000,
  singlePassMaxMails: 12,
  mapBatchMaxMails: 10,
  mapBatchMaxChars: 16000,
});
export const PACKET_ID_PATTERN = /^dpkt_[a-f0-9]{32}$/;
const CORRELATION_PATTERN = /^dc_[A-Za-z0-9_-]{8,64}$/;
const DEFAULT_KNOWLEDGE_ASSESSMENT = Object.freeze({ decision: 'not_reusable', reason: '未发现可复用知识' });
const SUBJECT_PREFIX_PATTERN = /^(?:\s*(?:re|fwd|fw|回复|转发|答复)\s*[:：]\s*)+/i;
const FULL_DATE_PATTERN = /(\d{4})[年/.-](\d{1,2})[月/.-](\d{1,2})日?/g;
const UNREADABLE_ATTACHMENT_MODES = new Set(['ocr_required', 'unsupported']);

function issue(path, reason, extra = {}) {
  return { path, reason, ...extra };
}

/**
 * A refused decision keeps the run open and returns the same correction shape
 * the legacy submit path uses, so the host can fix the decision instead of
 * starting over or guessing why the seal did not happen.
 */
function invalid(message, { path = '/decision', reason_code, nextAction = null, ...extra } = {}) {
  return Object.assign(new Error(message), {
    code: 'DAILY_SEMANTIC_INPUT_INVALID',
    details: {
      failure_stage: 'validate', business_write_started: false, retryable_repair: true,
      validation_issues: [issue(path, reason_code, extra)], next_action: nextAction,
    },
  });
}

export function isValidCorrelationId(value) {
  return typeof value === 'string' && CORRELATION_PATTERN.test(value);
}

export function isValidPacketId(value) {
  return typeof value === 'string' && PACKET_ID_PATTERN.test(value);
}

/**
 * Derive report readability and knowledge capture eligibility from the compact
 * attachment DTO emitted by `briefing.js` / `daily-analysis-read.js`:
 * - `unread` / `ready` / `available`: already has readable text; knowledge
 *   validator decides whether a capture snapshot backs it (`unknown`).
 * - `raw_only` with a supported parser `read_mode` (or explicit `local_parse`):
 *   readable for the report via `local_parse: true`, never a knowledge snapshot.
 * - `not_cached` / `not_parsed` / `ocr_required` / `unsupported`: unreadable.
 */
export function attachmentEligibility({ availability, read_mode } = {}) {
  if (read_mode === 'local_parse') {
    return { report_readable: true, knowledge_eligible: 'no' };
  }
  if (availability === 'unread' || availability === 'ready' || availability === 'available') {
    return { report_readable: true, knowledge_eligible: 'unknown' };
  }
  if (availability === 'raw_only' && typeof read_mode === 'string' && read_mode.length > 0
    && !UNREADABLE_ATTACHMENT_MODES.has(read_mode)) {
    return { report_readable: true, knowledge_eligible: 'no' };
  }
  return { report_readable: false, knowledge_eligible: 'no' };
}

/**
 * The compact projection already drops recipient lists and body overshoot. Add
 * only the two facts the SOP needs before a read: whether this run can read the
 * attachment for the report, and whether its source can back a capture.
 */
export function projectPacketMail(mail) {
  const attachments = (mail.attachments ?? []).map(({ attachment_id, filename, mime_type, size, availability, read_mode }) => ({
    attachment_id, filename, mime_type: mime_type ?? null, size: size ?? null,
    availability: availability ?? null, read_mode: read_mode ?? null,
    ...attachmentEligibility({ availability, read_mode }),
  }));
  return { ...mail, attachments };
}

function normalizeSubjectKey(subject) {
  return String(subject ?? '').replace(SUBJECT_PREFIX_PATTERN, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 120);
}

function normalizeDateMatches(text) {
  const out = [];
  for (const match of text.matchAll(FULL_DATE_PATTERN)) {
    out.push(`${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`);
  }
  return out;
}

function extractDeadlineDates(mail) {
  const dates = new Set();
  for (const entry of mail.deadlines ?? []) {
    const candidate = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' ? (entry.date ?? entry.deadline ?? entry.raw ?? entry.text) : null);
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const normalized = normalizeDateMatches(trimmed);
    if (normalized.length) normalized.forEach(date => dates.add(date));
    else dates.add(trimmed.slice(0, 40));
  }
  return [...dates].sort();
}

function isFocusMail(mail, deadlineDates, taskMailIndexes) {
  if (mail.level === 'P0' || mail.level === 'P1') return true;
  if (deadlineDates.length > 0) return true;
  if (taskMailIndexes.has(mail.mail_index)) return true;
  if (mail.principal_in_to === true && mail.replied_by_me !== true) return true;
  if (Array.isArray(mail.analysis_hints) && mail.analysis_hints.length > 0) return true;
  if ((mail.attachments ?? []).some(attachment => attachment.report_readable)) return true;
  return false;
}

/**
 * Deterministic programmatic pre-processing stage:
 * 1) Priority triage (focus vs routine vs replied vs attachments)
 * 2) Server-thread grouping plus independent unthreaded subject-cluster hints
 * 3) Deadline inventory and cross-mail conflict candidate detection
 * 4) Context-bounded single-pass vs thread-coherent map-reduce work plan
 */
export function preprocessPacket(mails, { analysisPlan = null, existingTasks = [] } = {}) {
  const focusMailIndexes = [];
  const routineMailIndexes = [];
  const repliedMailIndexes = [];
  const attachmentMailIndexes = [];
  const deadlinesByMail = new Map();
  const taskMailIndexes = new Set(
    existingTasks.map(task => task?.mail_index).filter(idx => Number.isSafeInteger(idx)),
  );

  for (const mail of mails) {
    const dates = extractDeadlineDates(mail);
    deadlinesByMail.set(mail.mail_index, dates);
    if (isFocusMail(mail, dates, taskMailIndexes)) focusMailIndexes.push(mail.mail_index);
    else routineMailIndexes.push(mail.mail_index);
    if (mail.replied_by_me === true) repliedMailIndexes.push(mail.mail_index);
    if ((mail.attachments ?? []).length > 0) attachmentMailIndexes.push(mail.mail_index);
  }

  // Thread identity only comes from the verified server thread_id. Unthreaded
  // mails may share a normalized-subject hint among themselves, but never join
  // a server thread or become thread identities.
  const clusterMap = new Map();
  const addToCluster = (key, kind, subjectKey, mail) => {
    const entry = clusterMap.get(key) ?? {
      kind,
      subject_key: subjectKey,
      mail_indexes: [],
      replied_by_me: false,
      has_deadline: false,
      dates: new Set(),
    };
    entry.mail_indexes.push(mail.mail_index);
    if (mail.replied_by_me === true) entry.replied_by_me = true;
    const dates = deadlinesByMail.get(mail.mail_index) ?? [];
    if (dates.length) {
      entry.has_deadline = true;
      dates.forEach(date => entry.dates.add(date));
    }
    clusterMap.set(key, entry);
  };

  for (const mail of mails) {
    if (!mail.thread_id) continue;
    const subjectKey = normalizeSubjectKey(mail.subject);
    addToCluster(`thread:${mail.thread_id}`, 'thread', subjectKey, mail);
  }
  for (const mail of mails) {
    if (mail.thread_id) continue;
    const subjectKey = normalizeSubjectKey(mail.subject);
    if (!subjectKey) continue;
    addToCluster(`subject:${subjectKey}`, 'subject_cluster', subjectKey, mail);
  }

  const groups = [];
  const groupById = new Map();
  const groupByMail = new Map();
  const groupDates = new Map();
  let groupSeq = 0;
  for (const entry of clusterMap.values()) {
    if (entry.mail_indexes.length < 2) continue;
    entry.mail_indexes.sort((a, b) => a - b);
    groupSeq += 1;
    const groupId = `grp_${groupSeq}`;
    const group = {
      group_id: groupId,
      kind: entry.kind,
      subject_key: entry.subject_key,
      mail_indexes: entry.mail_indexes,
      replied_by_me: entry.replied_by_me,
      has_deadline: entry.has_deadline,
    };
    groups.push(group);
    groupById.set(groupId, group);
    groupDates.set(groupId, entry.dates);
    for (const mailIndex of entry.mail_indexes) groupByMail.set(mailIndex, groupId);
  }

  const deadlineConflictGroupIds = new Set();
  const deadlineSignals = [];
  for (const mail of mails) {
    const dates = deadlinesByMail.get(mail.mail_index) ?? [];
    if (!dates.length) continue;
    const groupId = groupByMail.get(mail.mail_index) ?? null;
    const groupDistinct = groupId ? groupDates.get(groupId)?.size ?? 0 : 0;
    const conflict = dates.length > 1 || groupDistinct > 1;
    if (conflict && groupId) deadlineConflictGroupIds.add(groupId);
    deadlineSignals.push({
      mail_index: mail.mail_index,
      dates,
      group_id: groupId,
      conflict_candidate: conflict,
    });
  }

  // Build thread-coherent, context-bounded batches for agent execution.
  const focusSet = new Set(focusMailIndexes);
  const mailByIndex = new Map(mails.map(mail => [mail.mail_index, mail]));
  const totalChars = mails.reduce((sum, mail) => sum + (mail.text?.length ?? 0) + (mail.subject?.length ?? 0), 0);
  const useSinglePass = mails.length <= COORDINATE_LIMITS.singlePassMaxMails
    && analysisPlan?.state !== 'sharded'
    && totalChars <= COORDINATE_LIMITS.mapBatchMaxChars;

  const shardIndexesFor = (mailIndexes) => {
    const shards = new Set();
    for (const mailIndex of mailIndexes) {
      const mail = mailByIndex.get(mailIndex);
      for (const shard of mail?.shards ?? []) {
        if (Number.isSafeInteger(shard.shard_index)) shards.add(shard.shard_index);
      }
    }
    return [...shards].sort((a, b) => a - b);
  };

  let batches;
  if (mails.length === 0) {
    batches = [];
  } else if (useSinglePass) {
    const mailIndexes = mails.map(mail => mail.mail_index);
    batches = [{
      batch_index: 0,
      mail_indexes: mailIndexes,
      focus_count: focusMailIndexes.length,
      char_estimate: totalChars,
      shard_indexes: shardIndexesFor(mailIndexes),
    }];
  } else {
    // Keep same-group mails together as atomic units when they fit within one batch.
    const units = [];
    const placed = new Set();
    for (const mail of mails) {
      if (placed.has(mail.mail_index)) continue;
      const groupId = groupByMail.get(mail.mail_index);
      const group = groupId ? groupById.get(groupId) : null;
      const members = group && group.mail_indexes.length <= COORDINATE_LIMITS.mapBatchMaxMails
        ? group.mail_indexes.filter(idx => !placed.has(idx))
        : [mail.mail_index];
      members.forEach(idx => placed.add(idx));
      const chars = members.reduce((sum, idx) => {
        const record = mailByIndex.get(idx);
        return sum + (record?.text?.length ?? 0) + (record?.subject?.length ?? 0);
      }, 0);
      units.push({ mail_indexes: members, chars });
    }

    batches = [];
    let currentMails = [];
    let currentChars = 0;
    const flushBatch = () => {
      if (!currentMails.length) return;
      currentMails.sort((a, b) => a - b);
      batches.push({
        batch_index: batches.length,
        mail_indexes: currentMails,
        focus_count: currentMails.filter(idx => focusSet.has(idx)).length,
        char_estimate: currentChars,
        shard_indexes: shardIndexesFor(currentMails),
      });
      currentMails = [];
      currentChars = 0;
    };
    for (const unit of units) {
      const wouldExceedCount = currentMails.length + unit.mail_indexes.length > COORDINATE_LIMITS.mapBatchMaxMails;
      const wouldExceedChars = currentMails.length > 0 && currentChars + unit.chars > COORDINATE_LIMITS.mapBatchMaxChars;
      if (wouldExceedCount || wouldExceedChars) flushBatch();
      currentMails.push(...unit.mail_indexes);
      currentChars += unit.chars;
    }
    flushBatch();
  }

  const batchByMail = new Map();
  for (const batch of batches) {
    for (const mailIndex of batch.mail_indexes) batchByMail.set(mailIndex, batch.batch_index);
  }
  const crossBatchGroupIds = groups
    .filter(group => new Set(group.mail_indexes.map(idx => batchByMail.get(idx))).size > 1)
    .map(group => group.group_id);

  return {
    triage: {
      focus_mail_indexes: focusMailIndexes,
      routine_mail_indexes: routineMailIndexes,
      replied_mail_indexes: repliedMailIndexes,
      attachment_mail_indexes: attachmentMailIndexes,
    },
    groups,
    deadline_signals: deadlineSignals,
    work_plan: {
      strategy: batches.length > 1 || analysisPlan?.state === 'sharded' ? 'map_reduce' : 'single_pass',
      batch_count: batches.length,
      max_batch_mails: COORDINATE_LIMITS.mapBatchMaxMails,
      batches,
      reduce_inputs: {
        cross_batch_group_ids: crossBatchGroupIds,
        deadline_conflict_group_ids: [...deadlineConflictGroupIds],
        existing_tasks_count: existingTasks.length,
      },
    },
  };
}

function identityOf(mail) {
  return {
    mail_index: mail.mail_index, preview_end: mail.preview_end, text_chars: mail.text_chars,
    attachments: (mail.attachments ?? [])
      .map(({ attachment_id, availability, read_mode }) => `${attachment_id}:${availability ?? ''}:${read_mode ?? ''}`)
      .sort(),
  };
}

export function packetDigest(packet) {
  const material = {
    packet_version: SEMANTIC_PACKET_VERSION,
    contract: SEMANTIC_PACKET_CONTRACT,
    run_id: packet.run_id, report_date: packet.report_date,
    cursor: packet.cursor, counts: packet.counts,
    analysis_plan: packet.analysis_plan, template: packet.template,
    preprocessed: packet.preprocessed ?? null,
    mails: (packet.mails ?? []).map(identityOf),
    existing_tasks: (packet.existing_tasks ?? []).map(({ action_id, version }) => ({ action_id, version })),
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

/**
 * Identity is a digest of the run and every slot the model has seen. Re-reading
 * the same window yields the same packet; changed evidence yields a new id so a
 * stale step cannot seal a decision against material it never read.
 */
export function withPacketIdentity(packet) {
  const digest = packetDigest(packet);
  return { ...packet, packet_id: `dpkt_${digest.slice(0, 32)}` };
}

export function buildSemanticPacket({ slot, mails, page, correlationId }) {
  const projectedMails = mails.map(projectPacketMail);
  const existingTasks = page.existing_tasks ?? [];
  const preprocessed = preprocessPacket(projectedMails, { analysisPlan: page.analysis_plan, existingTasks });
  return withPacketIdentity({
    contract: SEMANTIC_PACKET_CONTRACT,
    ...(correlationId ? { correlation_id: correlationId } : {}),
    run_id: slot.run_id,
    report_date: slot.report_date,
    cursor: slot.cursor ?? page.cursor,
    counts: slot.counts ?? page.counts,
    mails: projectedMails,
    analysis_plan: page.analysis_plan,
    preprocessed,
    template: page.analysis_template ?? { summary: '', messages: [], connections: [], actions: [], knowledge_proposals: [] },
    ...(existingTasks.length ? { existing_tasks: existingTasks } : {}),
    ...(page.task_context ? { task_context: page.task_context } : {}),
  });
}

/** Validate the wire packet the host receives, including its page cursor. */
export function assertSemanticPacket(packet) {
  assertContract(SEMANTIC_PACKET_CONTRACT, packet);
  return packet;
}

/**
 * Fill only the defaults the legacy submit path fills (plus routine
 * not_reusable knowledge_assessment when omitted), and refuse a decision that
 * does not describe this packet's slots or required shards in order. Business
 * validation stays where it already lives: the evidence seal and the v2 contract.
 */
export function normalizeDecision(decision, { packet, nextAction = null } = {}) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision))
    throw invalid('The semantic decision must be an object', {
      path: '/decision', reason_code: 'DECISION_NOT_OBJECT', nextAction });
  const mails = packet?.mails ?? [];
  const messages = Array.isArray(decision.messages) ? decision.messages : [];
  const expected = mails.map(({ mail_index }) => mail_index);
  const actual = messages.map((message) => message?.mail_index);
  const mismatch = actual.length === expected.length
    ? actual.findIndex((mailIndex, index) => mailIndex !== expected[index])
    : Math.min(actual.length, expected.length);
  if (mismatch !== -1) throw invalid('Every slot must be decided once, in packet order', {
    path: '/decision/messages', reason_code: 'ORDERED_COVERAGE_REQUIRED', nextAction,
    expected_count: expected.length, actual_count: actual.length,
    mail_offset: mismatch, expected_mail_index: expected[mismatch] ?? null, actual_mail_index: actual[mismatch] ?? null,
  });
  const levelByIndex = new Map(mails.map(({ mail_index, level }) => [mail_index, level]));
  const actions = (decision.actions ?? []).map(({ mail_index, ...action }, index) => {
    if (!levelByIndex.has(mail_index)) throw invalid('An action item points at a mail outside this packet', {
      path: `/decision/actions/${index}/mail_index`, reason_code: 'MAIL_NOT_IN_RUN', nextAction,
      mail_index, action_offset: index,
    });
    return { priority: levelByIndex.get(mail_index) === 'P0' ? 'high' : 'normal',
      responsibility: null, outcome: null, existing_action: null, deadline_sources: [], ...action, mail_index };
  });
  const required = packet?.analysis_plan?.required_shard_summaries ?? 0;
  const shards = Array.isArray(decision.shards) ? decision.shards : [];
  if (required === 0 && shards.length) throw invalid('This batch needs no shard summaries', {
    path: '/decision/shards', reason_code: 'UNEXPECTED_SHARD_SUMMARIES', nextAction,
    expected_count: 0, actual_count: shards.length,
  });
  if (required > 0) {
    if (shards.length !== required) {
      throw invalid('Shard summaries must match required_shard_summaries', {
        path: '/decision/shards', reason_code: 'ORDERED_SHARDS_REQUIRED', nextAction,
        rule: 'SHARD_SUMMARY_COUNT_MISMATCH', expected_count: required, actual_count: shards.length,
      });
    }
    const actualIndices = shards.map(item => item?.shard_index);
    if (actualIndices.some((shardIndex, position) => shardIndex !== position)) {
      throw invalid('Shard summaries must be ordered 0..N-1', {
        path: '/decision/shards', reason_code: 'ORDERED_SHARDS_REQUIRED', nextAction,
        rule: 'SHARD_SUMMARY_ORDER_MISMATCH', expected_count: required, actual_count: shards.length,
        expected_shard_indices: Array.from({ length: required }, (_, index) => index),
        actual_shard_indices: actualIndices,
      });
    }
  }
  const analysis = {
    summary: decision.summary,
    messages: messages.map(({ mail_index, facts, interpretation, action_state, knowledge_assessment, risk, evidence_gaps }) => ({
      mail_index, facts, interpretation, action_state,
      knowledge_assessment: knowledge_assessment ?? { ...DEFAULT_KNOWLEDGE_ASSESSMENT },
      ...(risk === undefined ? {} : { risk }), ...(evidence_gaps === undefined ? {} : { evidence_gaps }),
    })),
    connections: decision.connections ?? [],
    actions,
    knowledge_proposals: decision.knowledge_proposals ?? [],
    ...(required ? { shards } : {}),
  };
  assertContract(SEMANTIC_DECISION_CONTRACT, analysis);
  return analysis;
}

const EVIDENCE_SECTIONS = new Set(['body', 'attachment']);

/**
 * A round lists at most twelve items and explains which judgement each one can
 * change. Anything outside the packet, or beyond the round budget, is refused
 * with the bound so the host can narrow the request instead of retrying blindly.
 */
export function validateEvidenceRequest(request, { packet, roundsUsed = 0, nextAction = null } = {}) {
  if (roundsUsed >= COORDINATE_LIMITS.evidenceRounds)
    throw invalid('This batch has used its optional evidence rounds', {
      path: '/evidence_request', reason_code: 'EVIDENCE_ROUNDS_EXHAUSTED', nextAction,
      max_rounds: COORDINATE_LIMITS.evidenceRounds,
    });
  const items = Array.isArray(request?.items) ? request.items : null;
  if (!items?.length) throw invalid('An evidence request needs at least one item', {
    path: '/evidence_request/items', reason_code: 'EVIDENCE_REQUEST_EMPTY', nextAction });
  if (items.length > COORDINATE_LIMITS.evidenceItemsPerRound)
    throw invalid('An evidence request lists too many items', {
      path: '/evidence_request/items', reason_code: 'EVIDENCE_REQUEST_TOO_LARGE', nextAction,
      max_items: COORDINATE_LIMITS.evidenceItemsPerRound, actual_items: items.length,
    });
  const byIndex = new Map((packet?.mails ?? []).map((mail) => [mail.mail_index, mail]));
  return items.map((item, index) => {
    const path = `/evidence_request/items/${index}`;
    const mail = byIndex.get(item?.mail_index);
    if (!mail) throw invalid('An evidence request points at a mail outside this packet', {
      path: `${path}/mail_index`, reason_code: 'MAIL_NOT_IN_RUN', nextAction,
      item_offset: index, mail_index: item?.mail_index ?? null,
    });
    if (!EVIDENCE_SECTIONS.has(item?.section)) throw invalid('Unsupported evidence section', {
      path: `${path}/section`, reason_code: 'EVIDENCE_SECTION_INVALID', nextAction,
      item_offset: index, section: item?.section ?? null,
    });
    let attachment = null;
    if (item.section === 'attachment') {
      attachment = mail.attachments?.find(({ attachment_id }) => attachment_id === item.attachment_id) ?? null;
      if (!attachment)
        throw invalid('An evidence request points at an attachment outside this packet', {
          path: `${path}/attachment_id`, reason_code: 'EVIDENCE_REF_UNKNOWN', nextAction,
          item_offset: index, mail_index: mail.mail_index, attachment_id: item?.attachment_id ?? null,
        });
    }
    const maxChars = Number.isSafeInteger(item.max_chars)
      ? Math.min(Math.max(item.max_chars, 1), COORDINATE_LIMITS.evidenceChars) : COORDINATE_LIMITS.evidenceChars;
    // Body reads default to the end of what the model already saw; an explicit
    // offset may still go back to 0 when the preview itself is in question.
    const offset = Number.isSafeInteger(item.offset) && item.offset >= 0 ? item.offset
      : item.section === 'body' ? (mail.next_offset ?? 0) : 0;
    const localParse = item.section === 'attachment'
      ? (typeof item.local_parse === 'boolean'
        ? item.local_parse
        : (attachment?.availability === 'raw_only' || attachment?.read_mode === 'local_parse'))
      : undefined;
    return { mail_index: mail.mail_index, section: item.section,
      ...(item.section === 'attachment' ? { attachment_id: item.attachment_id, ...(localParse ? { local_parse: true } : {}) } : {}),
      offset, max_chars: maxChars, ...(item.reason ? { reason: item.reason } : {}) };
  });
}

export function evidenceRoundState(slot) {
  const rounds = slot?.coordination?.evidence_rounds;
  const used = Number.isSafeInteger(rounds) && rounds >= 0 ? rounds : 0;
  return { rounds_used: used, rounds_left: Math.max(0, COORDINATE_LIMITS.evidenceRounds - used) };
}
