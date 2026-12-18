/**
 * Run-scoped daily run sessions.
 *
 * The daily automation guard keeps five invariants in the host hook: one start
 * per day, snapshot binding, submission idempotence with a repair budget, one
 * deploy, and one verification. All but "block the turn" are data facts the CLI
 * already owns, so this store makes them CLI state and the hook a thin adapter.
 *
 * One file per run holds the phase and the attempts. A signed
 * `daily-run-session-v1` token binds `(run_id, run_fingerprint, principal_id)`
 * and is handed to any host (Codex, DSH, cron, a person) so the same run can be
 * resumed without re-reading the briefing to guess identity. The token is a
 * handle, not a grant: every entry re-derives the fingerprint from the briefing
 * it was given and refuses a token or document that disagrees.
 *
 * Attempts are claimed before the side effect and settled after it, the same
 * order the guard uses, because an interrupted deploy may have written remotely
 * and an interrupted submission may have written locally.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { replacePath } from '../install/atomic.js';
import { KnowledgeError } from '../knowledge/errors.js';
import { paths } from '../paths.js';
import { dailyRunFingerprint } from './daily-source-context.js';

const RUN_SESSION_DOMAIN = 'daily-run-session-v1';
const RUN_SESSION_VERSION = 1;
// A run file is read-modify-written. Two concurrent claims would both see
// `opened`, so the store serializes on a sibling lock file. A lock older than a
// minute belongs to a process that died; reclaiming it beats asking the host to
// recover by hand.
const LOCK_SUFFIX = '.lock';
const LOCK_STALE_MS = 60_000;
const MAX_ANALYSIS_ATTEMPTS = 2;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const FINGERPRINT_PATTERN = /^sha256:[a-f0-9]{64}$/;
// The guard digests the raw request (64 hex); the CLI reports `sha256:<hex>`.
// Both spellings name one input, so accept either and store the canonical form.
const INPUT_HASH_PATTERN = /^(?:sha256:)?[a-f0-9]{64}$/;
const MAX_TOKEN_LENGTH = 16384;
export const RUN_SESSION_PHASES = Object.freeze(['opened', 'active', 'ready', 'blocked', 'deployed', 'verified', 'empty']);
const ANALYSIS_STATUSES = Object.freeze([null, 'unknown', 'ready', 'rejected', 'failed']);
const DEPLOY_STATUSES = Object.freeze([null, 'unknown', 'ready', 'sent_unverified', 'failed', 'blocked', 'needs_user_action']);
const DEPLOY_OUTCOMES = Object.freeze(['ready', 'sent_unverified', 'failed', 'blocked', 'needs_user_action', 'unknown']);
const VERIFICATION_STATUSES = Object.freeze([null, 'unknown', 'ready', 'failed']);
const DOCUMENT_KEYS = Object.freeze(['analysis_attempts', 'analysis_input_hash', 'analysis_status', 'created_at',
  'deploy_attempted', 'deploy_status', 'phase', 'principal_id', 'run_fingerprint', 'run_id', 'updated_at',
  'verification_attempted', 'verification_status', 'version']);

function isValidReportDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function canonicalInputHash(value) {
  if (typeof value !== 'string' || !INPUT_HASH_PATTERN.test(value)) throw new KnowledgeError('INVALID_ARGUMENT');
  return value.startsWith('sha256:') ? value : `sha256:${value}`;
}

function principalId(principal) {
  if (typeof principal?.principal_id !== 'string' || !principal.principal_id) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  return principal.principal_id;
}

export function runSessionPath(runId, { root = paths.data } = {}) {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) throw new KnowledgeError('INVALID_ARGUMENT');
  return join(root, 'run-sessions', `${runId}.json`);
}

// Same shape as atomicWriteJson, but a run session is private local state:
// create the directory 0700 and the file 0600 before the atomic replace.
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

function isInteger(value, minimum) {
  return Number.isInteger(value) && value >= minimum;
}

function assertDocumentShape(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const keys = Object.keys(document).sort();
  if (keys.length !== DOCUMENT_KEYS.length || keys.some((key, index) => key !== DOCUMENT_KEYS[index]))
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  if (document.version !== RUN_SESSION_VERSION || typeof document.run_id !== 'string' || !RUN_ID_PATTERN.test(document.run_id)
    || typeof document.run_fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(document.run_fingerprint)
    || typeof document.principal_id !== 'string' || !document.principal_id
    || !RUN_SESSION_PHASES.includes(document.phase)
    || !isInteger(document.analysis_attempts, 0) || document.analysis_attempts > MAX_ANALYSIS_ATTEMPTS
    || !ANALYSIS_STATUSES.includes(document.analysis_status)
    || (document.analysis_input_hash !== null
      && (typeof document.analysis_input_hash !== 'string' || !FINGERPRINT_PATTERN.test(document.analysis_input_hash)))
    || typeof document.deploy_attempted !== 'boolean' || !DEPLOY_STATUSES.includes(document.deploy_status)
    || typeof document.verification_attempted !== 'boolean' || !VERIFICATION_STATUSES.includes(document.verification_status)
    || typeof document.created_at !== 'string' || typeof document.updated_at !== 'string')
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  return document;
}

/** Returns null for an absent file; a present but unsafe one is an error. */
function loadSessionDocument(path) {
  let raw;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  }
  let document;
  try { document = JSON.parse(raw); } catch { throw new KnowledgeError('SOURCE_NOT_AVAILABLE'); }
  return assertDocumentShape(document);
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

/** Re-derive the run identity from the token, and from the briefing when given. */
function sessionBinding({ run_session_token, briefing = null, principal, signer }) {
  if (typeof run_session_token !== 'string' || !run_session_token || run_session_token.length > MAX_TOKEN_LENGTH)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const expectedPrincipal = principalId(principal);
  let payload;
  try { payload = signer.verify(RUN_SESSION_DOMAIN, run_session_token); }
  catch { throw new KnowledgeError('SOURCE_NOT_AVAILABLE'); }
  if (!payload || payload.version !== RUN_SESSION_VERSION || typeof payload.run_id !== 'string'
    || !RUN_ID_PATTERN.test(payload.run_id) || typeof payload.run_fingerprint !== 'string'
    || !FINGERPRINT_PATTERN.test(payload.run_fingerprint) || payload.principal_id !== expectedPrincipal)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  if (briefing !== null) {
    if (briefing?.pipeline !== 'daily' || briefing.run_id !== payload.run_id || !Array.isArray(briefing.emails))
      throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    if (dailyRunFingerprint(briefing) !== payload.run_fingerprint) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  }
  return Object.freeze({ run_id: payload.run_id, run_fingerprint: payload.run_fingerprint, principal_id: payload.principal_id });
}

function assertDocumentBinding(document, binding) {
  if (!document || document.run_id !== binding.run_id || document.run_fingerprint !== binding.run_fingerprint
    || document.principal_id !== binding.principal_id) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
}

function signToken({ run_id, run_fingerprint, principal_id }, signer) {
  return signer.sign(RUN_SESSION_DOMAIN, { version: RUN_SESSION_VERSION, run_id, run_fingerprint, principal_id });
}

export function projectRunSession(document) {
  return {
    run_id: document.run_id, run_fingerprint: document.run_fingerprint, principal_id: document.principal_id,
    phase: document.phase, analysis_attempts: document.analysis_attempts,
    analysis_status: document.analysis_status, analysis_input_hash: document.analysis_input_hash,
    deploy_attempted: document.deploy_attempted, deploy_status: document.deploy_status,
    verification_attempted: document.verification_attempted, verification_status: document.verification_status,
    created_at: document.created_at, updated_at: document.updated_at,
  };
}

function stamp(document) {
  document.updated_at = new Date().toISOString();
  return document;
}

/**
 * Idempotently create the run's session and return its token.
 *
 * Repeating the call on the same run, briefing and principal returns the same
 * token and the current phase, so an interrupted first response is retried
 * without rerunning the pipeline.
 */
export function openRunSession({ run_id, report_date, briefing, principal, signer, root = paths.data }) {
  if (typeof run_id !== 'string' || !RUN_ID_PATTERN.test(run_id)) throw new KnowledgeError('INVALID_ARGUMENT');
  if (!isValidReportDate(report_date)) throw new KnowledgeError('INVALID_ARGUMENT');
  if (!briefing || briefing.pipeline !== 'daily' || briefing.run_id !== run_id || !Array.isArray(briefing.emails))
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const briefingDate = briefing.meta?.date;
  if (typeof briefingDate === 'string' && briefingDate && briefingDate !== report_date)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const run_fingerprint = dailyRunFingerprint(briefing);
  const principal_id = principalId(principal);
  const path = runSessionPath(run_id, { root });
  const { document, created } = withSessionLock(path, () => {
    const existing = loadSessionDocument(path);
    if (existing) {
      assertDocumentBinding(existing, { run_id, run_fingerprint, principal_id });
      return { document: existing, created: false };
    }
    const now = new Date().toISOString();
    const fresh = {
      version: RUN_SESSION_VERSION, run_id, run_fingerprint, principal_id,
      // An empty window is a completed run: nothing to analyze, submit or deploy.
      phase: briefing.emails.length === 0 ? 'empty' : 'opened',
      analysis_attempts: 0, analysis_status: null, analysis_input_hash: null,
      deploy_attempted: false, deploy_status: null,
      verification_attempted: false, verification_status: null,
      created_at: now, updated_at: now,
    };
    writeSessionFile(path, fresh);
    return { document: fresh, created: true };
  });
  return { run_session_token: signToken(document, signer), report_date, created, ...projectRunSession(document) };
}

/**
 * Claim the run's one start. `opened` is the only allowed source phase, so a
 * second host that raced the first one is refused rather than replaying daily.
 */
export function claimStart({ run_session_token, briefing, principal, signer, root = paths.data }) {
  const binding = sessionBinding({ run_session_token, briefing, principal, signer });
  const path = runSessionPath(binding.run_id, { root });
  return withSessionLock(path, () => {
    const document = loadSessionDocument(path);
    assertDocumentBinding(document, binding);
    if (document.phase === 'empty') throw new KnowledgeError('INVALID_ARGUMENT');
    if (document.phase !== 'opened') throw new KnowledgeError('IDEMPOTENCY_IN_PROGRESS');
    document.phase = 'active';
    stamp(document);
    writeSessionFile(path, document);
    return { run_session_token, ...projectRunSession(document) };
  });
}

/**
 * Claim one analysis submission for `input_hash`.
 *
 * The claim is persisted before the caller writes anything: an interrupted
 * submission stays `unknown` instead of looking like it never ran. The same
 * input twice is a correction that was not a correction, and the third attempt
 * exceeds the repair budget, which blocks the run.
 */
export function recordSubmit({ run_session_token, input_hash, briefing, principal, signer, root = paths.data }) {
  const binding = sessionBinding({ run_session_token, briefing, principal, signer });
  const canonical = canonicalInputHash(input_hash);
  const path = runSessionPath(binding.run_id, { root });
  return withSessionLock(path, () => {
    const document = loadSessionDocument(path);
    assertDocumentBinding(document, binding);
    if (document.analysis_input_hash === canonical) throw new KnowledgeError('IDEMPOTENCY_CONFLICT');
    if (document.phase === 'opened') throw new KnowledgeError('INVALID_ARGUMENT');
    if (document.phase !== 'active') throw new KnowledgeError('IDEMPOTENCY_IN_PROGRESS');
    if (document.analysis_attempts >= MAX_ANALYSIS_ATTEMPTS) {
      document.phase = 'blocked';
      stamp(document);
      writeSessionFile(path, document);
      throw new KnowledgeError('INVALID_ARGUMENT');
    }
    document.analysis_attempts += 1;
    document.analysis_input_hash = canonical;
    document.analysis_status = 'unknown';
    stamp(document);
    writeSessionFile(path, document);
    return { run_id: document.run_id, phase: document.phase, analysis_attempts: document.analysis_attempts,
      analysis_status: document.analysis_status };
  });
}

/**
 * Record what the claimed submission actually did.
 *
 * `ready` accepts the run for deployment. `rejected` is a pure validation
 * failure the caller may still repair while budget remains; `failed` and any
 * other terminal outcome block the run.
 */
export function settleSubmit({ run_session_token, status, briefing, principal, signer, root = paths.data }) {
  if (!['ready', 'rejected', 'failed'].includes(status)) throw new KnowledgeError('INVALID_ARGUMENT');
  const binding = sessionBinding({ run_session_token, briefing, principal, signer });
  const path = runSessionPath(binding.run_id, { root });
  return withSessionLock(path, () => {
    const document = loadSessionDocument(path);
    assertDocumentBinding(document, binding);
    if (document.analysis_attempts < 1) throw new KnowledgeError('INVALID_ARGUMENT');
    if (document.phase !== 'active') throw new KnowledgeError('IDEMPOTENCY_IN_PROGRESS');
    document.analysis_status = status;
    if (status === 'ready') document.phase = 'ready';
    else if (status === 'failed') document.phase = 'blocked';
    stamp(document);
    writeSessionFile(path, document);
    return { run_id: document.run_id, phase: document.phase,
      analysis_attempts: document.analysis_attempts, analysis_status: document.analysis_status };
  });
}

/**
 * Claim the run's one deploy.
 *
 * A repeat is refused and the recorded outcome is degraded to `unknown`,
 * because the second invocation may have written remotely after the first one
 * settled: the run can no longer claim a known deploy.
 */
export function claimDeploy({ run_session_token, briefing, principal, signer, root = paths.data }) {
  const binding = sessionBinding({ run_session_token, briefing, principal, signer });
  const path = runSessionPath(binding.run_id, { root });
  return withSessionLock(path, () => {
    const document = loadSessionDocument(path);
    assertDocumentBinding(document, binding);
    if (document.deploy_attempted) {
      document.deploy_status = 'unknown';
      stamp(document);
      writeSessionFile(path, document);
      throw new KnowledgeError('IDEMPOTENCY_IN_PROGRESS');
    }
    if (document.phase !== 'ready') throw new KnowledgeError('INVALID_ARGUMENT');
    document.deploy_attempted = true;
    document.deploy_status = 'unknown';
    document.phase = 'deployed';
    stamp(document);
    writeSessionFile(path, document);
    return { run_id: document.run_id, phase: document.phase, deploy_attempted: true, deploy_status: 'unknown' };
  });
}

/** Record the outcome of the claimed deploy. Does not extend the deploy claim. */
export function recordDeploy({ run_session_token, status, briefing, principal, signer, root = paths.data }) {
  if (!DEPLOY_OUTCOMES.includes(status)) throw new KnowledgeError('INVALID_ARGUMENT');
  const binding = sessionBinding({ run_session_token, briefing, principal, signer });
  const path = runSessionPath(binding.run_id, { root });
  return withSessionLock(path, () => {
    const document = loadSessionDocument(path);
    assertDocumentBinding(document, binding);
    if (!document.deploy_attempted) throw new KnowledgeError('INVALID_ARGUMENT');
    document.deploy_status = status;
    stamp(document);
    writeSessionFile(path, document);
    // The settle view reads the attempt flag, so the record has to answer it
    // instead of letting a missing field fall back to a guess.
    return { run_id: document.run_id, phase: document.phase,
      deploy_attempted: document.deploy_attempted, deploy_status: document.deploy_status };
  });
}

/** Claim the run's one verification, mirroring the deploy claim. */
export function claimVerification({ run_session_token, briefing, principal, signer, root = paths.data }) {
  const binding = sessionBinding({ run_session_token, briefing, principal, signer });
  const path = runSessionPath(binding.run_id, { root });
  return withSessionLock(path, () => {
    const document = loadSessionDocument(path);
    assertDocumentBinding(document, binding);
    if (document.verification_attempted) throw new KnowledgeError('IDEMPOTENCY_IN_PROGRESS');
    if (document.phase !== 'deployed' || !document.deploy_attempted) throw new KnowledgeError('INVALID_ARGUMENT');
    document.verification_attempted = true;
    document.verification_status = 'unknown';
    stamp(document);
    writeSessionFile(path, document);
    return { run_id: document.run_id, phase: document.phase, verification_attempted: true,
      verification_status: 'unknown' };
  });
}

export function recordVerification({ run_session_token, status, briefing, principal, signer, root = paths.data }) {
  if (!['ready', 'failed'].includes(status)) throw new KnowledgeError('INVALID_ARGUMENT');
  const binding = sessionBinding({ run_session_token, briefing, principal, signer });
  const path = runSessionPath(binding.run_id, { root });
  return withSessionLock(path, () => {
    const document = loadSessionDocument(path);
    assertDocumentBinding(document, binding);
    if (!document.verification_attempted) throw new KnowledgeError('INVALID_ARGUMENT');
    document.verification_status = status;
    document.phase = status === 'ready' ? 'verified' : 'blocked';
    stamp(document);
    writeSessionFile(path, document);
    return { run_id: document.run_id, phase: document.phase,
      verification_attempted: document.verification_attempted, verification_status: document.verification_status };
  });
}

/**
 * Read the run's state without writing.
 *
 * A token, when supplied, is verified against the document so a host that
 * resumes the wrong run learns it immediately. An absent run file is reported
 * as `exists: false` rather than an error: "has this run been opened" is a
 * question the guard asks before it has anything to resume.
 */
export function readRunSession({ run_id, run_session_token = null, briefing = null, principal = null, signer = null,
  root = paths.data }) {
  const path = runSessionPath(run_id, { root });
  const document = loadSessionDocument(path);
  if (run_session_token) {
    const binding = sessionBinding({ run_session_token, briefing, principal, signer });
    assertDocumentBinding(document, binding);
    return { exists: true, run_session_token, ...projectRunSession(document) };
  }
  if (!document) return { exists: false, run_id, phase: null };
  return { exists: true, ...projectRunSession(document) };
}
