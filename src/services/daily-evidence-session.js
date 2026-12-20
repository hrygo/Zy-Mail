import { DAILY_WORKFLOW_MAX_RECEIPTS } from '../domain/pipeline/daily-limits.js';
/**
 * Run-scoped daily evidence sessions.
 *
 * A signed `daily-read-v1` receipt is a long opaque token, and the daily SOP
 * used to make the Agent copy it into `analysis-submit` by hand. One wrong
 * character invalidated the whole run. This store keeps the exact token beside
 * the run and hands the Agent a short `receipt_ref` instead.
 *
 * The session is a lookup handle, not an authorization grant: every append and
 * resolve still verifies the run id, the run fingerprint, the local principal
 * and the receipt signature. Receipts are proofs of a read the CLI already
 * performed; the file stores tokens and nothing else (no body, no attachment
 * bytes).
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { replacePath } from '../install/atomic.js';
import { KnowledgeError } from '../knowledge/errors.js';
import { paths } from '../paths.js';
import { dailyRunFingerprint } from './daily-source-context.js';
import { workflowDateFromRun } from './daily-workflow-state.js';

const SESSION_DOMAIN = 'daily-evidence-session-v1';
// A session file is read-modify-written. Two concurrent appends would lose a
// receipt, so the store serializes on a sibling lock file. A lock older than a
// minute belongs to a process that died; reclaiming it is cheaper than asking
// the Agent to recover.
const LOCK_SUFFIX = '.lock';
const LOCK_STALE_MS = 60_000;
// Legacy evidence sessions expire after a day. Current workflows can finish historical runs.
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_VERSION = 1;
const LEGACY_MAX_RECEIPTS = 256;
export { DAILY_WORKFLOW_MAX_RECEIPTS } from '../domain/pipeline/daily-limits.js';
const MAX_RECEIPT_REFS = 64;
const MAX_SIGNED_LENGTH = 16384;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const REF_ID_PATTERN = /^(?:mail|attachment):[A-Za-z0-9._:-]{1,200}$/;
const RECEIPT_REF_PATTERN = /^der_[A-Za-z0-9_-]{22}$/;
const FINGERPRINT_PATTERN = /^sha256:[a-f0-9]{64}$/;

export function dailyEvidenceReceiptCapacity(runId) {
  return workflowDateFromRun(runId) ? DAILY_WORKFLOW_MAX_RECEIPTS : LEGACY_MAX_RECEIPTS;
}

export function isEvidenceReceiptRef(value) {
  return typeof value === 'string' && RECEIPT_REF_PATTERN.test(value);
}

// Mirrors the report-date check in daily-analysis-read.js without loading that
// module into every attachment read.
function isValidReportDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

/**
 * `receipt_ref` is derived from the signed token, so the same read always maps
 * to the same short handle and a retry stays idempotent.
 */
export function evidenceReceiptRef(signedReceipt) {
  const digest = createHash('sha256').update(`daily-evidence-receipt-v1\0${signedReceipt}`).digest('base64url');
  return `der_${digest.slice(0, 22)}`;
}

export function evidenceSessionPath(runId, { root = paths.data } = {}) {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) throw new KnowledgeError('INVALID_ARGUMENT');
  return join(root, 'evidence', `${runId}.json`);
}

// Same style as atomicWriteJson, but a session is private local state: create
// the directory 0700 and the file 0600 before the atomic replace.
function writeSessionFile(path, document) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    replacePath(temporary, path, { platform: process.platform });
  } finally {
    try { unlinkSync(temporary); } catch {}
  }
  return path;
}

/** Returns null for an absent session; a present but unsafe one is an error. */
function loadSessionDocument(path) {
  let raw;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  }
  let document;
  try { document = JSON.parse(raw); } catch { throw new KnowledgeError('SOURCE_NOT_AVAILABLE'); }
  if (!document || typeof document !== 'object' || Array.isArray(document) || document.version !== SESSION_VERSION
    || typeof document.run_id !== 'string' || !RUN_ID_PATTERN.test(document.run_id)
    || typeof document.run_fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(document.run_fingerprint)
    || typeof document.principal_id !== 'string' || !document.principal_id || typeof document.created_at !== 'string'
    || !document.receipts || typeof document.receipts !== 'object' || Array.isArray(document.receipts))
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const entries = Object.entries(document.receipts);
  if (entries.length > dailyEvidenceReceiptCapacity(document.run_id)) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  for (const [refId, signed] of entries) {
    if ((!REF_ID_PATTERN.test(refId) && !isEvidenceReceiptRef(refId))
      || typeof signed !== 'string' || !signed || signed.length > MAX_SIGNED_LENGTH
      || (isEvidenceReceiptRef(refId) && refId !== evidenceReceiptRef(signed)))
      throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  }
  return document;
}

function assertDocumentBinding(document, binding) {
  if (!document || document.run_id !== binding.run_id || document.run_fingerprint !== binding.run_fingerprint
    || document.principal_id !== binding.principal_id) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
}

/** Verify a session handle against the current run, fingerprint and principal. */
function sessionBinding({ evidence_session, briefing, principal, signer }) {
  if (!briefing || briefing.pipeline !== 'daily' || typeof briefing.run_id !== 'string'
    || !Array.isArray(briefing.emails)
    || typeof evidence_session !== 'string' || !evidence_session || evidence_session.length > MAX_SIGNED_LENGTH
    || typeof principal?.principal_id !== 'string' || !principal.principal_id)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE', { details: { reason_code: 'EVIDENCE_SESSION_INVALID' } });
  let payload;
  try { payload = signer.verify(SESSION_DOMAIN, evidence_session); }
  catch (error) {
    const reason_code = error?.code === 'INVALID_ARGUMENT'
      ? 'EVIDENCE_SESSION_SIGNATURE_INVALID' : 'EVIDENCE_SIGNER_UNAVAILABLE';
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE', { details: { reason_code } });
  }
  if (!payload || payload.version !== SESSION_VERSION || payload.run_id !== briefing.run_id
    || payload.run_fingerprint !== dailyRunFingerprint(briefing)
    || payload.principal_id !== principal.principal_id)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE', { details: { reason_code: 'EVIDENCE_SESSION_BINDING_MISMATCH' } });
  return { run_id: payload.run_id, run_fingerprint: payload.run_fingerprint, principal_id: payload.principal_id };
}

function withSessionLock(path, fn) {
  const lock = `${path}${LOCK_SUFFIX}`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const acquire = () => {
    const fd = openSync(lock, 'wx', 0o600);
    closeSync(fd);
  };
  try {
    acquire();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let stale = false;
    try { stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS; } catch { stale = true; }
    if (!stale) throw new KnowledgeError('IDEMPOTENCY_IN_PROGRESS');
    try { unlinkSync(lock); } catch {}
    // Two hosts can judge the same lock stale and both try to reclaim it. Whoever
    // loses the second acquire must see the busy contract, not a bare EEXIST.
    try { acquire(); } catch (error) {
      if (error?.code === 'EEXIST') throw new KnowledgeError('IDEMPOTENCY_IN_PROGRESS');
      throw error;
    }
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(lock); } catch {}
  }
}

/** Drop expired legacy sessions. Best effort: never blocks a read. */
function pruneExpiredSessions(directory) {
  let names;
  try { names = readdirSync(directory); } catch { return; }
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const name of names) {
    if (!name.endsWith('.json') || workflowDateFromRun(name.slice(0, -5))) continue;
    const candidate = join(directory, name);
    try { if (statSync(candidate).mtimeMs < cutoff) unlinkSync(candidate); } catch {}
  }
}

/**
 * Idempotently create or load the run's evidence session.
 *
 * The handle is a signed statement of `(run_id, run_fingerprint, principal_id)`,
 * so repeating the call returns the same value and an interrupted first
 * response can be retried without rerunning the pipeline.
 */
export function openEvidenceSession({ run_id, report_date, briefing, principal, signer, root = paths.data }) {
  if (!briefing || briefing.run_id !== run_id || briefing.pipeline !== 'daily'
    || !Array.isArray(briefing.emails)
    || typeof principal?.principal_id !== 'string' || !principal.principal_id)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  if (!isValidReportDate(report_date)) throw new KnowledgeError('INVALID_ARGUMENT');
  // An empty window has no emails to analyze or evidence to bind; refuse
  // before touching disk or recording analysis_started (matches claimStart).
  if (briefing.emails.length === 0) throw new KnowledgeError('INVALID_ARGUMENT');
  const briefingDate = briefing.meta?.date;
  if (typeof briefingDate === 'string' && briefingDate && briefingDate !== report_date)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const run_fingerprint = dailyRunFingerprint(briefing);
  const path = evidenceSessionPath(run_id, { root });
  pruneExpiredSessions(dirname(path));
  // Load and create share one lock. Creating outside it let a concurrent append
  // land between the read and the write, and the fresh document then overwrote it.
  const { document, created } = withSessionLock(path, () => {
    const existing = loadSessionDocument(path);
    if (existing) {
      if (existing.run_id !== run_id || existing.run_fingerprint !== run_fingerprint
        || existing.principal_id !== principal.principal_id) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
      return { document: existing, created: false };
    }
    const fresh = { version: SESSION_VERSION, run_id, run_fingerprint,
      principal_id: principal.principal_id, created_at: new Date().toISOString(), receipts: {} };
    writeSessionFile(path, fresh);
    return { document: fresh, created: true };
  });
  const evidence_session_ref = signer.sign(SESSION_DOMAIN, { version: SESSION_VERSION, run_id,
    run_fingerprint, principal_id: principal.principal_id });
  return { evidence_session_ref, run_id, report_date, created,
    receipts: Object.keys(document.receipts).length };
}

function attachmentReceiptEntries(document, signer, refId) {
  const matches = [];
  for (const [key, signed] of Object.entries(document.receipts)) {
    let receipt;
    try { receipt = signer.verify('daily-read-v1', signed); }
    catch { throw new KnowledgeError('SOURCE_NOT_AVAILABLE'); }
    if (receipt?.run_id !== document.run_id || receipt.run_fingerprint !== document.run_fingerprint
      || receipt.principal_id !== document.principal_id) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    if (receipt.ref_id === refId) matches.push([key, receipt]);
  }
  return matches;
}

function attachmentChanged(attachmentId) {
  return new KnowledgeError('SOURCE_NOT_AVAILABLE', {
    details: { reason_code: 'ATTACHMENT_CHANGED_AFTER_READ', attachment_id: attachmentId },
  });
}

/**
 * Keep distinct signed ranges. The portable workflow supersedes an older
 * observation only when a new read starts at the beginning of the attachment.
 */
export function appendEvidenceReceipt({ evidence_session, signed_receipt, briefing, principal, signer,
  root = paths.data, replacePriorAttachmentObservation = false }) {
  const binding = sessionBinding({ evidence_session, briefing, principal, signer });
  if (typeof signed_receipt !== 'string' || !signed_receipt || signed_receipt.length > MAX_SIGNED_LENGTH)
    throw new KnowledgeError('INVALID_ARGUMENT');
  let receipt;
  try { receipt = signer.verify('daily-read-v1', signed_receipt); }
  catch { throw new KnowledgeError('SOURCE_NOT_AVAILABLE'); }
  if (receipt?.run_id !== binding.run_id || receipt.run_fingerprint !== binding.run_fingerprint
    || receipt.principal_id !== binding.principal_id
    || typeof receipt.ref_id !== 'string' || !REF_ID_PATTERN.test(receipt.ref_id))
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const path = evidenceSessionPath(binding.run_id, { root });
  return withSessionLock(path, () => {
    const document = loadSessionDocument(path);
    assertDocumentBinding(document, binding);
    let superseded = false;
    const observation = receipt.source_observation;
    if (replacePriorAttachmentObservation && receipt.ref_id.startsWith('attachment:')) {
      for (const [key, previous] of attachmentReceiptEntries(document, signer, receipt.ref_id)) {
        if (previous.content_hash !== receipt.content_hash
          || previous.source_observation?.raw_sha256 !== observation?.raw_sha256) {
          if (receipt.start !== 0) throw attachmentChanged(Number(receipt.ref_id.slice('attachment:'.length)));
          delete document.receipts[key];
          superseded = true;
        }
      }
    }
    const shortRef = evidenceReceiptRef(signed_receipt);
    if (document.receipts[receipt.ref_id] === signed_receipt || document.receipts[shortRef] === signed_receipt) {
      if (superseded) writeSessionFile(path, document);
      return { ref_id: receipt.ref_id, receipt_ref: shortRef, appended: false };
    }
    if (Object.hasOwn(document.receipts, shortRef)) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    const maxReceipts = dailyEvidenceReceiptCapacity(binding.run_id);
    if (Object.keys(document.receipts).length >= maxReceipts) {
      if (!workflowDateFromRun(binding.run_id)) throw new KnowledgeError('INVALID_ARGUMENT');
      throw Object.assign(new Error('Daily evidence receipt capacity is exhausted'), {
        code: 'DAILY_EVIDENCE_CAPACITY', details: { max_evidence_receipts: maxReceipts, evidence_ref: receipt.ref_id },
      });
    }
    const key = Object.hasOwn(document.receipts, receipt.ref_id) ? shortRef : receipt.ref_id;
    document.receipts[key] = signed_receipt;
    writeSessionFile(path, document);
    return { ref_id: receipt.ref_id, receipt_ref: shortRef, appended: true };
  });
}

/**
 * Resolve short receipt handles back to the exact signed tokens.
 *
 * A handle that is absent from the session, or bound to another run, principal
 * or fingerprint, is a hard failure: the caller must re-read the evidence
 * rather than submit a guess.
 */
export function resolveEvidenceReceipts({ evidence_session, receipt_refs, briefing, principal, signer, root = paths.data }) {
  const binding = sessionBinding({ evidence_session, briefing, principal, signer });
  if (!Array.isArray(receipt_refs) || receipt_refs.length > MAX_RECEIPT_REFS
    || receipt_refs.some(ref => !isEvidenceReceiptRef(ref)))
    throw new KnowledgeError('INVALID_ARGUMENT');
  const path = evidenceSessionPath(binding.run_id, { root });
  const document = loadSessionDocument(path);
  assertDocumentBinding(document, binding);
  const known = new Map();
  for (const signed of Object.values(document.receipts)) known.set(evidenceReceiptRef(signed), signed);
  const seen = new Set();
  const resolved = [];
  for (const ref of receipt_refs) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    const signed = known.get(ref);
    if (!signed) throw new KnowledgeError('SOURCE_NOT_AVAILABLE', { details: { reason_code: 'EVIDENCE_REF_UNKNOWN' } });
    let receipt;
    try { receipt = signer.verify('daily-read-v1', signed); }
    catch { throw new KnowledgeError('SOURCE_NOT_AVAILABLE'); }
    if (receipt?.run_id !== binding.run_id || receipt.run_fingerprint !== binding.run_fingerprint
      || receipt.principal_id !== binding.principal_id)
      throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    resolved.push(signed);
  }
  return resolved;
}

function loadDailyEvidenceDocument(path, briefing, principal) {
  const document = loadSessionDocument(path);
  if (document) assertDocumentBinding(document, { run_id: briefing.run_id, run_fingerprint: dailyRunFingerprint(briefing),
    principal_id: principal.principal_id });
  return document;
}

/** Read the portable workflow's internal proofs without exporting any handle. */
export function listDailyEvidenceReceipts({ briefing, principal, root = paths.data }) {
  const document = loadDailyEvidenceDocument(evidenceSessionPath(briefing.run_id, { root }), briefing, principal);
  return document ? [...new Set(Object.values(document.receipts))] : [];
}

/** Reject a stale continuation even if the replacement cannot yield a signed page. */
export function assertDailyAttachmentReadHash({
  briefing, principal, signer, attachmentId, localParse = false, rawSha256, textHash, root = paths.data,
}) {
  const path = evidenceSessionPath(briefing.run_id, { root });
  const document = loadDailyEvidenceDocument(path, briefing, principal);
  if (!document) return;
  const receipts = attachmentReceiptEntries(document, signer, `attachment:${attachmentId}`);
  const changed = ([, { source_observation: prior, content_hash }]) =>
    (prior?.kind === 'local_parse') === localParse
    && ((rawSha256 !== undefined && prior?.raw_sha256 !== rawSha256)
      || (textHash !== undefined && content_hash !== textHash));
  if (receipts.some(changed)) throw attachmentChanged(attachmentId);
}

/** Remove the proofs for a single attachment from an unsealed workflow. */
export function discardDailyAttachmentEvidence({ briefing, principal, signer, attachmentId, root = paths.data }) {
  const path = evidenceSessionPath(briefing.run_id, { root });
  return withSessionLock(path, () => {
    const document = loadDailyEvidenceDocument(path, briefing, principal);
    if (!document) return 0;
    const receipts = attachmentReceiptEntries(document, signer, `attachment:${attachmentId}`);
    for (const [key] of receipts) delete document.receipts[key];
    if (receipts.length) writeSessionFile(path, document);
    return receipts.length;
  });
}
