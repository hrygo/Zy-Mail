#!/usr/bin/env node
// Codex-host guard for the opt-in Zy-Mail daily automation.
//
// The guard is a continuation adapter, not the run's source of truth. The CLI
// owns start uniqueness, submission idempotence and the repair budget, the one
// deploy and the one verification (`pipeline run-session`); this file keeps the
// four things only a host can do: arm its own Stop handshake, persist that a
// `daily` call is in flight before it starts (there is no run to bind yet),
// keep the turn alive, and report a terminal block truthfully. It never reads
// the mail database and never retries a command that may have had side effects.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MARKER = 'ZYMAIL_DAILY_GUARD_V1';
const RESUME_MARKER = 'ZYMAIL_DAILY_RESUME_V1';
const ANALYSIS_INSTRUCTIONS = '非空日报用守卫 submit <session_id> 从 stdin 提交同 run 的 analysis-submit JSON。保留原请求并解析 JSON 回执，包括非零退出。收到 INVALID_ARGUMENT 且回执 failure_stage=validate、business_write_started=false 时，按 validation_issues 修正后提交一次。';
const AUTOMATION_ID = 'Automation ID: zymail';
const MAX_ANALYSIS_INPUT_BYTES = 2 * 1024 * 1024;
const ROOT = process.env.ZYMAIL_DAILY_GUARD_DIR || join(homedir(), '.codex', 'automations', 'zymail', 'guard');
const DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(id);
const sameCursor = (a, b) => a?.committed === true && b?.committed === true
  && Number.isInteger(a.start_exclusive) && Number.isInteger(a.end_inclusive)
  && a.start_exclusive === b.start_exclusive && a.end_inclusive === b.end_inclusive;
const sameCounts = (a, b) => ['total', 'p0', 'p1', 'p2'].every((key) =>
  Number.isInteger(a?.[key]) && a[key] >= 0 && a[key] === b?.[key]);
const statePath = (id) => join(ROOT, `${id}.json`);
const isDailyAutomation = (prompt) => {
  if (typeof prompt !== 'string') return false;
  const lines = prompt.split(/\r?\n/);
  return lines.includes(AUTOMATION_ID) && lines.includes(MARKER);
};
const isRunSessionPhase = (phase) => typeof phase === 'string'
  && ['opened', 'active', 'ready', 'blocked', 'deployed', 'verified', 'empty'].includes(phase);

function load(id) {
  if (!validId(id)) throw new Error('Invalid guard session id');
  return JSON.parse(readFileSync(statePath(id), 'utf8'));
}

function save(id, state) {
  const tmp = join(ROOT, `.${id}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, statePath(id));
}

function withLock(id, fn) {
  if (!validId(id)) throw new Error('Invalid guard session id');
  const path = join(ROOT, `${id}.lock`);
  const fd = openSync(path, 'wx', 0o600);
  try { return fn(); } finally { closeSync(fd); unlinkSync(path); }
}

// Serialize starts, recovery and deploys across sessions so a peer cannot
// begin the same run's deployment between the recovery check and its claim.
function withGuardLock(fn) {
  const path = join(ROOT, '.daily-guard.lock');
  const fd = openSync(path, 'wx', 0o600);
  try { return fn(); } finally { closeSync(fd); unlinkSync(path); }
}

function recoveryRequest(prompt) {
  if (typeof prompt !== 'string' || !prompt.includes(RESUME_MARKER)) return null;
  const lines = prompt.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const session = /^session_id: ([a-zA-Z0-9_-]{8,128})$/.exec(lines[1] || '')?.[1];
  const run = /^run_id: ([a-zA-Z0-9_-]{8,128})$/.exec(lines[2] || '')?.[1];
  if (lines.length !== 4 || lines[0] !== RESUME_MARKER || !session || !run
      || lines[3] !== '我授权在原会话续做此 run，不重跑 daily。') throw new Error('Invalid recovery request');
  return { session, run };
}

function invoke(args, input) {
  const result = spawnSync('zy-mail', args, { input, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  let envelope = null;
  try { envelope = JSON.parse(result.stdout); } catch { /* outcome is unknown */ }
  return { result, envelope };
}

// Only a complete supported command-result-v1 failure can establish a known
// outcome. A timeout or truncated/malformed receipt remains unknown.
function explicitFailure(result, e, command) {
  const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const string = (value) => typeof value === 'string' && value.length > 0;
  const effects = ['local_read', 'remote_read', 'local_write', 'remote_write', 'external_notification', 'destructive_remote'];
  return Number.isInteger(result.status) && !result.signal && !result.error && object(e)
    && e.schema_version === 1 && e.product === 'zy-mail' && e.command === command
    && typeof e.cli_version === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(e.cli_version)
    && e.contract_version === '1.0' && ['failed', 'blocked', 'needs_user_action'].includes(e.status)
    && typeof e.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(e.code)
    && string(e.message) && typeof e.retryable === 'boolean'
    && object(e.side_effects) && Object.keys(e.side_effects).length === effects.length
    && effects.every((key) => typeof e.side_effects[key] === 'boolean') && object(e.data)
    && Array.isArray(e.warnings) && e.warnings.every((warning) => string(warning)
      || (object(warning) && string(warning.code) && string(warning.message)))
    && (e.next_action === null || (object(e.next_action) && string(e.next_action.code)));
}

function forward(result) {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) process.stderr.write(`${result.error.message}\n`);
  process.exitCode = Number.isInteger(result.status) ? result.status : 1;
}

const RUN_SESSION_CODES = ['PIPELINE_RUN_SESSION_OPENED', 'PIPELINE_RUN_SESSION_CLAIMED',
  'PIPELINE_RUN_SESSION_SETTLED', 'PIPELINE_RUN_SESSION_READY'];

// Every run-state question is answered by the CLI. The token travels with the
// request so the CLI re-checks the run, fingerprint and principal binding.
function runSession(input) {
  const output = invoke(['pipeline', 'run-session', '--input', '-', '--agent-json'], JSON.stringify(input));
  const e = output.envelope;
  const success = output.result.status === 0 && !output.result.error && !output.result.signal
    && e?.schema_version === 1 && e.product === 'zy-mail' && e.command === 'pipeline'
    && e.contract_version === '1.0' && e.status === 'ready'
    && RUN_SESSION_CODES.includes(e.code);
  return { ...output, success, knownFailure: !success && explicitFailure(output.result, e, 'pipeline') };
}

function sessionState(state) {
  if (!validId(state.run_id)) return null;
  const input = { action: 'state', run_id: state.run_id };
  if (typeof state.run_session_token === 'string' && state.run_session_token) input.run_session_token = state.run_session_token;
  const output = runSession(input);
  if (!output.success) return null;
  const data = output.envelope.data;
  return data && typeof data === 'object' && isRunSessionPhase(data.phase) ? data : null;
}

function projectRunSession(state, session) {
  if (!session || typeof session !== 'object' || !isRunSessionPhase(session.phase)) return false;
  state.run_session_phase = session.phase;
  if (session.stage === 'submit') {
    state.analysis_attempts = Number.isInteger(session.attempts) ? session.attempts : state.analysis_attempts || 0;
    state.analysis_status = session.status || null;
  } else if (session.stage === 'deploy') {
    state.deploy_attempted = (session.attempts || 0) > 0;
    state.deploy_status = session.status || null;
  } else if (session.stage === 'verify') {
    state.verification_attempted = (session.attempts || 0) > 0;
    state.verification_status = session.status || null;
  }
  if (session.phase === 'verified') state.phase = 'verified';
  return true;
}

function blocked(state, code) {
  state.phase = 'blocked';
  state.block_code = code;
}

function reportBlocked(state, event, message) {
  const last = event.last_assistant_message;
  const reported = typeof last === 'string' && /日报未完成|日报已阻塞|日报.*未完成.*阻塞/.test(last);
  if (typeof last === 'string' && last.trim() && !reported && !state.block_report_requested) {
    state.block_report_requested = true;
    save(state.session_id, state);
    return { decision: 'block', systemMessage: message,
      reason: `${message} 请在最终答复中明确报告“日报未完成，已阻塞”和具体原因；不得重跑 daily 或重发。` };
  }
  if (!reported) return { continue: false, stopReason: message, systemMessage: message };
  return { systemMessage: message };
}

function register(event) {
  const request = recoveryRequest(event.prompt);
  if (request) return recover(event, request);
  if (!isDailyAutomation(event.prompt)) return {};
  if (!validId(event.session_id)) throw new Error('Invalid guard session id');
  mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const path = statePath(event.session_id);
  if (!existsSync(path)) {
    try {
      writeFileSync(path, JSON.stringify({ version: 1, session_id: event.session_id, date: DATE, phase: 'activation_pending' }), { flag: 'wx', mode: 0o600 });
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const state = load(event.session_id);
  if (state.session_id !== event.session_id || state.date !== DATE) throw new Error('Guard session is stale or invalid');
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext:
    `Zy-Mail 日报守卫已登记本次会话。session_id=${event.session_id}；必须先结束本次尝试以触发 Stop 钩子握手，钩子会自动续做；握手前不得启动 daily。` } };
}

function bootstrap() {
  const id = process.env.CODEX_THREAD_ID;
  if (!validId(id)) throw new Error('Missing or invalid CODEX_THREAD_ID; daily is not allowed');
  mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  return withLock(id, () => {
    let state;
    if (!existsSync(statePath(id))) {
      state = { version: 1, session_id: id, date: DATE, phase: 'activation_pending' };
      save(id, state);
    } else {
      state = load(id);
      if (state.session_id !== id || state.date !== DATE) throw new Error('Guard session is stale or invalid');
      if (state.phase === 'armed' && state.stop_hook_verified !== true) {
        state.phase = 'activation_pending';
        save(id, state);
      } else if (!['activation_pending', 'armed'].includes(state.phase)) {
        throw new Error('Daily already started or blocked; do not bootstrap again');
      }
    }
    return summarize(state);
  });
}

function summarize(state) {
  const stale = state.date !== DATE;
  return { session_id: state.session_id, date: state.date,
    phase: stale ? 'blocked' : state.phase, recorded_phase: state.phase,
    run_id: state.run_id || null, counts: state.counts || null, cursor: state.cursor || null,
    snapshot_current: null, daily_code: state.daily_code || null, stop_hook_verified: state.stop_hook_verified === true,
    run_session_phase: state.run_session_phase || null,
    analysis_attempts: state.analysis_attempts || 0, analysis_status: state.analysis_status || null,
    analysis_code: state.analysis_code || null, analysis_issue_paths: state.analysis_issue_paths || [],
    deploy_attempted: Boolean(state.deploy_attempted),
    deploy_status: state.deploy_status || null,
    verification_attempted: Boolean(state.verification_attempted), verification_status: state.verification_status || null,
    block_code: stale ? 'DAILY_SESSION_STALE' : state.block_code || null };
}

function statusToday() {
  if (!existsSync(ROOT)) return { date: DATE, sessions: [] };
  const sessions = [];
  for (const name of readdirSync(ROOT)) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!validId(id)) continue;
    const state = load(id);
    if (state.session_id !== id) throw new Error('Guard session identity mismatch');
    if (state.date === DATE) sessions.push(summarize(state));
  }
  sessions.sort((a, b) => a.session_id.localeCompare(b.session_id));
  return { date: DATE, sessions };
}

function checkToday() {
  const { date, sessions } = statusToday();
  const inconsistent = sessions.some((s) =>
    (s.phase === 'verified' && (typeof s.run_id !== 'string' || !s.run_id || !Number.isInteger(s.counts?.total) || s.counts.total <= 0 || !s.deploy_attempted
      || !s.verification_attempted || s.verification_status !== 'ready' || s.block_code))
    || (s.phase === 'empty' && (typeof s.run_id !== 'string' || !s.run_id || s.counts?.total !== 0 || s.deploy_attempted || s.verification_attempted || s.block_code)));
  let status;
  if (!sessions.length) status = 'unobserved';
  else if (inconsistent || sessions.some((s) => ['blocked', 'daily_unknown'].includes(s.phase))) status = 'blocked';
  else if (sessions.some((s) => !['empty', 'verified'].includes(s.phase))) status = 'incomplete';
  else status = sessions.some((s) => s.phase === 'verified') ? 'locally_verified' : 'empty';
  return { date, scope: 'guarded_sessions_local_verification', ok: ['locally_verified', 'empty'].includes(status), status, sessions,
    ...(inconsistent ? { check_code: 'DAILY_STATE_INCONSISTENT' } : {}) };
}

// Open the CLI run session from the daily receipt's run and claim the run's one
// start. A claim failure means this run is already claimed elsewhere or its
// state is unusable, so the guard blocks instead of replaying daily.
function openAndClaim(state) {
  const opened = runSession({ action: 'open', run_id: state.run_id, report_date: state.date });
  if (!opened.success) {
    blocked(state, opened.knownFailure ? opened.envelope.code : 'RUN_SESSION_UNKNOWN');
    return false;
  }
  const data = opened.envelope.data;
  if (!data || data.run_id !== state.run_id || typeof data.run_session_token !== 'string' || !data.run_session_token
      || !isRunSessionPhase(data.phase)) {
    blocked(state, 'RUN_SESSION_RECEIPT_MISMATCH');
    return false;
  }
  state.run_session_token = data.run_session_token;
  state.run_session_phase = data.phase;
  if (state.daily_code === 'DAILY_OUTPUT_STAGED') {
    if (data.phase === 'ready') {
      state.analysis_status = 'ready';
      return true;
    }
    blocked(state, 'DAILY_STAGED_SESSION_NOT_READY');
    return false;
  }
  // An empty window has nothing to claim; the CLI records it as a finished run.
  if (data.phase === 'empty') {
    state.phase = 'empty';
    return true;
  }
  const claimed = runSession({ action: 'claim', run_session_token: state.run_session_token, stage: 'start' });
  if (!claimed.success) {
    blocked(state, claimed.knownFailure ? claimed.envelope.code : 'RUN_SESSION_UNKNOWN');
    return false;
  }
  const session = claimed.envelope.data?.run_session;
  if (!session || session.phase !== 'active') {
    blocked(state, 'RUN_SESSION_RECEIPT_MISMATCH');
    return false;
  }
  projectRunSession(state, session);
  return true;
}

function start(id) {
  return withGuardLock(() => withLock(id, () => {
    const s = load(id);
    if (s.date !== DATE || s.session_id !== id || !['armed', 'activation_pending'].includes(s.phase)) throw new Error('Daily already started or session is stale; do not retry');
    if (s.phase !== 'armed' || s.stop_hook_verified !== true) throw new Error('Stop hook not verified; no daily was started. Wait for the Stop handshake');
    s.phase = 'daily_unknown';
    save(id, s); // Persist before the only daily invocation: no run exists to bind yet.
    const { result, envelope: e } = invoke(['daily', '--agent-json']);
    if (result.status !== 0 || e?.product !== 'zy-mail' || e.command !== 'daily' || e.status !== 'ready') {
      const knownFailure = explicitFailure(result, e, 'daily');
      s.block_code = knownFailure ? e.code : 'DAILY_RESULT_UNKNOWN';
      if (knownFailure) s.phase = 'blocked';
      save(id, s);
      forward(result);
      if (process.exitCode === 0) process.exitCode = 1;
      return;
    }
    const d = e.data || {};
    if (!['DAILY_BRIEFING_READY', 'DAILY_OUTPUT_STAGED', 'DEPLOY_ALREADY_DONE'].includes(e.code)
        || d.pipeline !== 'daily' || typeof d.run_id !== 'string' || !d.run_id
        || (d.report_date || d.date) !== DATE || (d.report_date && d.report_date !== DATE)
        || (d.date && d.date !== DATE) || !sameCursor(d.cursor, d.cursor)
        || !sameCounts(d.counts, d.counts) || d.counts.total !== d.counts.p0 + d.counts.p1 + d.counts.p2
        || typeof d.paths?.briefing !== 'string') {
      blocked(s, 'DAILY_RECEIPT_IDENTITY_MISMATCH');
    } else {
      Object.assign(s, { run_id: d.run_id, cursor: d.cursor, counts: d.counts, briefing_path: d.paths.briefing,
        phase: 'active', daily_code: e.code, deploy_attempted: false, deploy_status: null,
        verification_attempted: false, verification_status: null });
      if (e.code === 'DEPLOY_ALREADY_DONE') {
        // `daily` reports the run already deployed; there is no earlier run
        // session to claim, so keep the legacy local projection for verify.
        s.deploy_attempted = true;
        s.deploy_status = 'already_done';
        s.legacy_deploy_done = true;
      } else if (openAndClaim(s) && d.counts.total === 0) {
        s.phase = 'empty';
      }
    }
    save(id, s);
    forward(result);
    if (s.phase === 'active' && s.run_session_phase === 'active' && !s.deploy_attempted) process.stderr.write(`${ANALYSIS_INSTRUCTIONS}\n`);
    if (s.phase === 'blocked') {
      process.stderr.write(`日报守卫阻塞：${s.block_code}。不得重跑 daily。\n`);
      process.exitCode = 1;
    }
  }));
}

function readAnalysisRequest() {
  if (process.stdin.isTTY) throw new Error('Expected analysis-submit JSON on stdin');
  const buffer = Buffer.allocUnsafe(MAX_ANALYSIS_INPUT_BYTES + 1);
  let size = 0;
  while (size < buffer.length) {
    const count = readSync(0, buffer, size, buffer.length - size, null);
    if (count === 0) break;
    size += count;
  }
  if (size > MAX_ANALYSIS_INPUT_BYTES) throw new Error('Analysis input exceeds 2 MiB');
  const raw = buffer.subarray(0, size);
  try { return { raw, input: JSON.parse(raw.toString('utf8')) }; }
  catch { throw new Error('Invalid analysis JSON'); }
}

function submit(id) {
  const { raw, input } = readAnalysisRequest();
  return withGuardLock(() => withLock(id, () => {
    const s = load(id);
    if (s.session_id !== id || s.date !== DATE || s.phase !== 'active' || s.stop_hook_verified !== true
        || s.deploy_attempted || s.verification_attempted || !s.counts?.total
        || typeof s.run_session_token !== 'string' || !s.run_session_token) {
      throw new Error('Analysis submission is not allowed for this session');
    }
    if (input?.run_id !== s.run_id) throw new Error('Analysis request run_id does not match this session');
    const current = sessionState(s);
    if (!current || current.phase !== 'active') throw new Error('Run session is not active for analysis');
    if (current.analysis_attempts >= 2) {
      blocked(s, 'ANALYSIS_INPUT_REJECTED');
      save(id, s);
      throw new Error('The repair budget for this run is exhausted');
    }

    // The CLI owns input idempotence: it is given the digest, not the payload,
    // and refuses the same digest twice and a third attempt.
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const claimed = runSession({ action: 'claim', run_session_token: s.run_session_token, stage: 'submit', input_hash: digest });
    if (!claimed.success) {
      const code = claimed.knownFailure ? claimed.envelope.code : 'ANALYSIS_SUBMISSION_UNKNOWN';
      if (code === 'IDEMPOTENCY_CONFLICT') throw new Error('The rejected analysis request must be corrected before resubmitting');
      if (code === 'INVALID_ARGUMENT') blocked(s, 'ANALYSIS_INPUT_REJECTED');
      else blocked(s, code);
      save(id, s);
      throw new Error(`Run session refused the analysis claim: ${s.block_code}`);
    }
    projectRunSession(s, claimed.envelope.data.run_session);
    s.analysis_status = 'unknown';
    s.analysis_code = 'ANALYSIS_SUBMISSION_UNKNOWN';
    delete s.analysis_issue_paths;
    save(id, s); // Persist before the side effect: an interrupted submit stays unknown.

    const { result, envelope: e } = invoke(['pipeline', 'analysis-submit', '--input', '-', '--agent-json'], raw);
    if (result.status === 0 && !result.error && !result.signal && e?.schema_version === 1
        && e.product === 'zy-mail' && e.command === 'pipeline' && e.contract_version === '1.0'
        && e.status === 'ready' && e.code === 'PIPELINE_ANALYSIS_ACCEPTED'
        && e.data?.run_id === s.run_id && e.data?.analysis_contract === 'agent-analysis-v2'
        && /^sha256:[a-f0-9]{64}$/.test(e.data?.analysis_hash ?? '')) {
      s.analysis_status = 'ready';
      s.analysis_code = e.code;
      const settledResult = runSession({ action: 'settle', run_session_token: s.run_session_token, stage: 'submit', outcome: 'ok' });
      if (!settledResult.success) {
        blocked(s, settledResult.knownFailure ? settledResult.envelope.code : 'RUN_SESSION_UNKNOWN');
      } else {
        projectRunSession(s, settledResult.envelope.data.run_session);
      }
    } else if (result.status === 1 && explicitFailure(result, e, 'pipeline')) {
      s.analysis_code = e.code;
      // P0 classifies a pure validation failure through the CLI's explicit
      // stage. The old all-false side-effect heuristic is gone: opening the
      // journal is not a business write, so that signal was both wrong and
      // redundant once the CLI reports the stage.
      const validationStage = e.status === 'failed' && e.code === 'INVALID_ARGUMENT'
        && e.data?.failure_stage === 'validate' && e.data?.business_write_started === false;
      if (validationStage) {
        s.analysis_status = 'rejected';
        if (Array.isArray(e.data.validation_issues)) {
          s.analysis_issue_paths = [...new Set(e.data.validation_issues.slice(0, 12).map(issue => issue?.path)
            .filter(path => typeof path === 'string' && path.length <= 240 && /^(\/[A-Za-z0-9_]+)+$/.test(path)))];
        }
        const settledResult = runSession({ action: 'settle', run_session_token: s.run_session_token, stage: 'submit', outcome: 'rejected' });
        if (!settledResult.success) {
          blocked(s, settledResult.knownFailure ? settledResult.envelope.code : 'RUN_SESSION_UNKNOWN');
        } else {
          projectRunSession(s, settledResult.envelope.data.run_session);
          s.analysis_status = 'rejected';
          if (s.analysis_attempts >= 2) blocked(s, 'ANALYSIS_INPUT_REJECTED');
        }
      } else {
        s.analysis_status = 'failed';
        blocked(s, e.code);
        const settledResult = runSession({ action: 'settle', run_session_token: s.run_session_token, stage: 'submit', outcome: 'failed' });
        if (settledResult.success) projectRunSession(s, settledResult.envelope.data.run_session);
        else if (settledResult.knownFailure) s.block_code = settledResult.envelope.code;
      }
    } else {
      // The submission may have written before the receipt was lost. Leave the
      // CLI claim unsettled: its status stays unknown and no retry is allowed.
      blocked(s, 'ANALYSIS_SUBMISSION_UNKNOWN');
    }
    save(id, s);
    forward(result);
    if (s.analysis_status !== 'ready' && process.exitCode === 0) process.exitCode = 1;
  }));
}

function deploy(id) {
  return withGuardLock(() => withLock(id, () => {
    const s = load(id);
    if (s.date !== DATE || s.phase !== 'active' || s.deploy_attempted || !s.counts?.total) throw new Error('Deploy is not allowed or was already attempted');
    if (s.analysis_status && s.analysis_status !== 'ready') throw new Error('Guarded analysis has not been accepted');
    const current = sessionState(s);
    if (!current || current.phase !== 'ready') throw new Error('Run session is not ready for deployment');

    const claimed = runSession({ action: 'claim', run_session_token: s.run_session_token, stage: 'deploy' });
    if (!claimed.success) {
      s.deploy_attempted = true;
      s.deploy_status = 'unknown';
      blocked(s, claimed.knownFailure ? claimed.envelope.code : 'DEPLOY_RESULT_UNKNOWN');
      save(id, s);
      throw new Error(`Run session refused the deploy claim: ${s.block_code}`);
    }
    projectRunSession(s, claimed.envelope.data.run_session);
    s.deploy_attempted = true;
    s.deploy_status = 'unknown';
    save(id, s); // An interrupted call may have written remotely.

    const { result, envelope: e } = invoke(['deploy', '--agent-json']);
    let settled = false;
    if (e?.product === 'zy-mail' && e.command === 'deploy' && e.data?.run_id === s.run_id
        && ['ready', 'sent_unverified', 'failed', 'blocked', 'needs_user_action'].includes(e.status)) {
      const accepted = e.status === 'ready' || e.status === 'sent_unverified';
      s.deploy_status = accepted ? e.status : 'unknown';
      s.deploy_code = e.code;
      // Preserve `sent_unverified` in the CLI run-session store so other hosts
      // reading `state` do not mistake an unverified delivery for `ready`.
      const outcome = e.status === 'sent_unverified' ? 'sent_unverified' : accepted ? 'ok' : 'failed';
      const settledResult = runSession({ action: 'settle', run_session_token: s.run_session_token, stage: 'deploy', outcome });
      if (settledResult.success) {
        projectRunSession(s, settledResult.envelope.data.run_session);
        s.deploy_status = accepted ? e.status : 'unknown';
        settled = true;
      } else {
        blocked(s, settledResult.knownFailure ? settledResult.envelope.code : 'RUN_SESSION_UNKNOWN');
      }
    } else {
      s.deploy_status = 'unknown';
      s.deploy_code = 'DEPLOY_RESULT_UNKNOWN';
    }
    save(id, s);
    forward(result);
    if (!settled || s.deploy_status === 'unknown') process.exitCode = 1;
  }));
}

function verify(id) {
  return withLock(id, () => {
    const s = load(id);
    if (s.date !== DATE || s.phase !== 'active' || !s.deploy_attempted || s.verification_attempted) throw new Error('Verification is not allowed or was already attempted');
    const legacy = s.legacy_deploy_done === true;
    if (!legacy) {
      const current = sessionState(s);
      if (!current || current.phase !== 'deployed') throw new Error('Run session is not deployed');
      const claimed = runSession({ action: 'claim', run_session_token: s.run_session_token, stage: 'verify' });
      if (!claimed.success) {
        s.verification_attempted = true;
        s.verification_status = 'unknown';
        blocked(s, claimed.knownFailure ? claimed.envelope.code : 'PIPELINE_VERIFICATION_UNKNOWN');
        save(id, s);
        throw new Error(`Run session refused the verification claim: ${s.block_code}`);
      }
      projectRunSession(s, claimed.envelope.data.run_session);
    }
    s.verification_attempted = true;
    s.verification_status = 'unknown';
    save(id, s);
    const { result, envelope: e } = invoke(['pipeline', 'verify', '--run-id', s.run_id, '--require-deploy', '--agent-json']);
    const d = e?.data;
    const accepted = result.status === 0 && e?.product === 'zy-mail' && e.command === 'pipeline' && e.status === 'ready'
      && e.code === 'PIPELINE_VERIFICATION_READY' && d?.ok === true && d.run_id === s.run_id
      && d.pipeline === 'daily' && d.require_deploy === true && d.run_status === 'completed'
      && sameCursor(d.cursor, s.cursor) && sameCounts(d.counts, s.counts)
      && Array.isArray(d.checks) && d.checks.length > 0 && d.checks.every((item) => item.status === 'ready');
    if (accepted) {
      s.phase = 'verified';
      s.verification_status = 'ready';
      if (!legacy) {
        const settledResult = runSession({ action: 'settle', run_session_token: s.run_session_token, stage: 'verify', outcome: 'ok' });
        if (!settledResult.success) {
          blocked(s, settledResult.knownFailure ? settledResult.envelope.code : 'RUN_SESSION_UNKNOWN');
        } else {
          projectRunSession(s, settledResult.envelope.data.run_session);
          s.phase = 'verified';
        }
      }
    } else {
      const code = e?.code === 'PIPELINE_VERIFICATION_FAILED' ? e.code : 'PIPELINE_VERIFICATION_UNKNOWN';
      blocked(s, code);
      if (!legacy) {
        const settledResult = runSession({ action: 'settle', run_session_token: s.run_session_token, stage: 'verify', outcome: 'failed' });
        if (settledResult.success) projectRunSession(s, settledResult.envelope.data.run_session);
        else if (settledResult.knownFailure) s.block_code = settledResult.envelope.code;
      }
    }
    save(id, s);
    forward(result);
    if (s.phase !== 'verified') {
      process.stderr.write(`日报守卫阻塞：${s.block_code}。不得重发或更换 run。\n`);
      process.exitCode = 1;
    }
  });
}

function recover(event, request) {
  if (!validId(event.session_id) || !validId(event.turn_id) || event.session_id !== request.session
      || !existsSync(statePath(event.session_id))) throw new Error('Recovery session or turn mismatch');
  return withGuardLock(() => withLock(event.session_id, () => {
    const s = load(event.session_id);
    if (s.session_id !== event.session_id || s.date !== DATE || s.run_id !== request.run
        || s.phase !== 'blocked' || s.stop_hook_verified !== true
        || s.last_stop_turn_id === event.turn_id
        || typeof s.run_session_token !== 'string' || !s.run_session_token
        || (s.recovery_history !== undefined && (!Array.isArray(s.recovery_history) || s.recovery_history.length > 0))) {
      throw new Error('Recovery is not allowed for this state');
    }
    // The CLI decides whether the run can still be resumed. Only an active
    // (repairable analysis), ready (deploy) or deployed (verify) run may be
    // continued; a CLI-blocked, verified, empty or unopened run may not.
    const current = sessionState(s);
    if (!current || !['active', 'ready', 'deployed'].includes(current.phase)) {
      throw new Error('Recovery is not allowed for this run');
    }
    if (current.phase === 'active'
        && (current.analysis_attempts >= 2 || !['rejected', null].includes(current.analysis_status))) {
      throw new Error('Recovery is not allowed for this run');
    }
    if (current.phase === 'ready' && (s.deploy_attempted || current.deploy_attempted)) {
      throw new Error('Recovery cannot repeat a deployment');
    }
    if (current.phase === 'deployed' && (!s.deploy_attempted || s.verification_attempted || current.verification_attempted)) {
      throw new Error('Recovery cannot repeat a verification');
    }
    s.recovery_history = [{ block_code: s.block_code, turn_id: event.turn_id, recovered_at: new Date().toISOString() }];
    s.phase = 'active';
    delete s.block_code;
    delete s.block_report_requested;
    s.run_session_phase = current.phase;
    save(event.session_id, s);
    const next = current.phase === 'ready' ? '使用守卫 deploy 部署。'
      : current.phase === 'deployed' ? '使用守卫 verify 验收部署尝试。' : ANALYSIS_INSTRUCTIONS;
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext:
      `已登记用户对原 run ${s.run_id} 的一次续做请求，历史阻塞证据已保留（CLI phase=${current.phase}）。先用 analysis-read 核对同一 run、日期、游标和计数，再用 pipeline evidence-open 取得 evidence_session_ref；用户授权后，可用 zy-mail attachment text --id <id> --run-id ${s.run_id} --evidence-session <ref> --local-parse --agent-json 对 XLSX 本地解析并取得短句柄 receipt_ref。${next} 不得重跑 daily 或重发，不得绕过守卫。未验收时明确报告日报未完成。` } };
  }));
}

function stop(event) {
  if (!validId(event.session_id) || !existsSync(statePath(event.session_id))) return {};
  return withLock(event.session_id, () => {
    const s = load(event.session_id);
    if (s.date !== DATE) return reportBlocked(s, event, '日报未完成，已阻塞：本次会话已跨日，不自动恢复旧 run。');
    if (s.phase === 'activation_pending') {
      s.phase = 'armed';
      s.stop_hook_verified = true;
      save(event.session_id, s);
      return { decision: 'block', reason: `本会话 Stop 钩子已接管；继续执行日报，使用守卫 start ${s.session_id} 启动本次唯一一次 daily。${ANALYSIS_INSTRUCTIONS} 不得绕过守卫或重复启动。` };
    }
    if (s.phase === 'daily_unknown') return reportBlocked(s, event,
      `日报未完成，已阻塞：${s.block_code || 'DAILY_RESULT_UNKNOWN'}。不得重跑 daily 或重发。`);
    if (s.phase === 'blocked') return reportBlocked(s, event,
      `日报未完成，已阻塞：${s.block_code || 'DAILY_RESULT_UNKNOWN'}。不得重跑 daily 或重发。`);
    if (!s.run_id) {
      if (s.phase === 'armed') return { decision: 'block', reason: '未发现受控 daily 回执；不得重复启动，先核实本次会话，无法确认时明确报告阻塞。' };
      return reportBlocked(s, event, '日报未完成，已阻塞：本次会话没有可续做的 run。');
    }
    // `daily` may report DEPLOY_ALREADY_DONE before this guard ever opened a
    // run session. There is no claim to make, so this legacy path keeps the
    // local deployment evidence and verifies through the read-only CLI check.
    if (s.legacy_deploy_done === true && !s.run_session_token) {
      if (s.verification_status === 'ready') return {};
      return { decision: 'block', reason: `日报已部署，尚未验收（${s.run_id}）。使用守卫 verify 验收部署尝试；不得重跑 daily 或重发。` };
    }

    const current = sessionState(s);
    if (!current) {
      blocked(s, 'RUN_SESSION_UNAVAILABLE');
      save(event.session_id, s);
      return reportBlocked(s, event, '日报未完成，已阻塞：无法读取 CLI run 状态，验收状态未知。');
    }
    s.run_session_phase = current.phase;
    const issuePaths = (s.analysis_issue_paths ?? []).slice(0, 3).join('、');
    const analysisReason = current.analysis_status === 'rejected' || s.analysis_status === 'rejected'
      ? ` 分析提交回执：${s.analysis_code || 'INVALID_ARGUMENT'}${issuePaths ? `（${issuePaths}）` : ''}。` : '';

    if (current.phase === 'verified' || current.phase === 'empty') {
      s.phase = current.phase;
      save(event.session_id, s);
      return {};
    }
    if (current.phase === 'blocked') return reportBlocked(s, event,
      `日报未完成，已阻塞：${s.block_code || 'RUN_SESSION_BLOCKED'}。${analysisReason} 不得重跑 daily 或重发。`);
    if (current.phase === 'opened') {
      blocked(s, 'RUN_SESSION_NOT_CLAIMED');
      save(event.session_id, s);
      return reportBlocked(s, event, '日报未完成，已阻塞：CLI run 已打开但未认领启动，不得重跑 daily。');
    }
    if (current.phase === 'active') {
      if (current.analysis_status === 'unknown') {
        blocked(s, 'ANALYSIS_SUBMISSION_UNKNOWN');
        save(event.session_id, s);
        return reportBlocked(s, event, '日报未完成，已阻塞：分析提交状态未知，不得重发或重跑 daily。');
      }
      save(event.session_id, s);
      const evidenceCorrection = current.analysis_status === 'rejected' && s.analysis_issue_paths?.includes('/evidence_session')
        ? ' 用原 run 的 pipeline evidence-open 重取引用，并通过 JSON 将 data.evidence_session_ref 原样填入 evidence_session。' : '';
      return { decision: 'block', reason: `日报尚未通过同一 run 的分析提交（${s.run_id}）。${analysisReason} ${ANALYSIS_INSTRUCTIONS}${evidenceCorrection} 修正后通过守卫 submit 提交；不得重跑 daily 或重发。` };
    }
    if (current.phase === 'ready') {
      save(event.session_id, s);
      return { decision: 'block', reason: `日报分析已提交，尚未部署（${s.run_id}）。沿原 run 完成知识步骤并通过守卫 deploy；不得重跑 daily 或重发。` };
    }
    // deployed
    save(event.session_id, s);
    return { decision: 'block', reason: `日报尚未通过同一 run 的部署验收（${s.run_id}）。使用守卫 verify 验收部署尝试；不得重跑 daily 或重发。` };
  });
}

try {
  const [action, id] = process.argv.slice(2);
  if (action === 'hook') {
    const event = JSON.parse(readFileSync(0, 'utf8'));
    let result = {};
    try {
      if (event.hook_event_name === 'UserPromptSubmit') result = register(event);
      else if (event.hook_event_name === 'Stop') result = stop(event);
    } catch {
      if (event.hook_event_name === 'Stop' && validId(event.session_id) && existsSync(statePath(event.session_id))) {
        result = event.stop_hook_active
          ? { systemMessage: '日报未完成，已阻塞：完成守卫无法读取本次状态；不要重跑 daily 或重发。' }
          : { decision: 'block', reason: '日报完成守卫无法读取本次状态；不要重跑 daily 或重发，请明确报告阻塞。' };
      } else if (event.hook_event_name === 'UserPromptSubmit' && typeof event.prompt === 'string'
          && event.prompt.includes(RESUME_MARKER)) {
        result = { decision: 'block', reason: '日报原 run 无法安全恢复；不要重跑 daily、部署或重发，请核对会话及回执。' };
      } else if (event.hook_event_name === 'UserPromptSubmit' && isDailyAutomation(event.prompt)) {
        result = { decision: 'block', reason: '日报完成守卫未能登记会话，请勿启动日报并报告阻塞。' };
      }
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (action === 'bootstrap') {
    if (id !== undefined) throw new Error('bootstrap derives its session ID from the host environment');
    process.stdout.write(`${JSON.stringify(bootstrap())}\n`);
  } else if (action === 'start') start(id);
  else if (action === 'submit') submit(id);
  else if (action === 'deploy') deploy(id);
  else if (action === 'verify') verify(id);
  else if (action === 'status') {
    process.stdout.write(`${JSON.stringify(summarize(load(id)))}\n`);
  } else if (action === 'status-today') process.stdout.write(`${JSON.stringify(statusToday())}\n`);
  else if (action === 'check-today') {
    const verdict = checkToday();
    process.stdout.write(`${JSON.stringify(verdict)}\n`);
    if (!verdict.ok) process.exitCode = 1;
  } else throw new Error('Usage: zy-mail-daily-guard <hook|bootstrap|start|submit|deploy|verify|status|status-today|check-today> [session_id]');
} catch (error) {
  process.stderr.write(`日报守卫：${error.message}\n`);
  process.exitCode = 1;
}
