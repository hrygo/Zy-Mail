import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The run session store defaults to `paths.data`, and `paths.js` resolves that
// at import time. Point the whole file at a throwaway ZYMAIL_HOME before any
// `src/` module is loaded.
const home = mkdtempSync(join(tmpdir(), 'daily-run-session-'));
process.env.HOME = home;
process.env.ZYMAIL_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { createRuntimeSigner } = await import('../src/knowledge/runtime.js');
const { dailyRunFingerprint } = await import('../src/services/daily-source-context.js');
const { claimDeploy, claimStart, claimVerification, openRunSession, readRunSession, recordDeploy, recordSubmit,
  recordVerification, runSessionPath, settleSubmit } = await import('../src/services/daily-run-session.js');

const REPORT_DATE = '2026-11-23';
const principal = { principal_id: 'local_cli', capabilities: ['knowledge_read', 'knowledge_write'] };
const signer = createRuntimeSigner({ keyPath: join(home, 'signing-key'), allowKeyCreation: true });

function briefingFor(runId, overrides = {}) {
  return {
    schema_version: 2,
    pipeline: 'daily',
    run_id: runId,
    generated_at: '2026-11-23T00:00:00.000Z',
    meta: { date: REPORT_DATE },
    cursor: { start_exclusive: 0, end_inclusive: 2, committed: true },
    emails: [
      { mail_index: 1, message_id: 'm-1', api_mid: 'api-1', level: 'P1', subject: '材料审核',
        from: 'sender@example.test', text: '请审核材料', attachments: [] },
      { mail_index: 2, message_id: 'm-2', api_mid: 'api-2', level: 'P2', subject: '阶段提醒',
        from: 'notice@example.test', text: '请核实阶段截止', attachments: [] },
    ],
    ...overrides,
  };
}

const hash = (text) => `sha256:${Buffer.from(text).toString('hex').padEnd(64, '0').slice(0, 64)}`;
const HEX_HASH = 'a'.repeat(64);

function sessionFile(runId) {
  return join(home, 'data', 'run-sessions', `${runId}.json`);
}

function openReady(runId) {
  const briefing = briefingFor(runId);
  const opened = openRunSession({ run_id: runId, report_date: REPORT_DATE, briefing, principal, signer });
  return { briefing, opened, token: opened.run_session_token };
}

test('open is idempotent, private and writes the whole state document', () => {
  const runId = 'daily-run-session-open';
  const briefing = briefingFor(runId);
  const first = openRunSession({ run_id: runId, report_date: REPORT_DATE, briefing, principal, signer });
  assert.equal(first.created, true);
  assert.equal(first.phase, 'opened');
  assert.equal(first.run_id, runId);
  assert.equal(typeof first.run_session_token, 'string');
  assert.ok(first.run_session_token.length > 40);
  assert.equal(runSessionPath(runId), sessionFile(runId));

  const document = JSON.parse(readFileSync(sessionFile(runId), 'utf8'));
  assert.deepEqual(Object.keys(document).sort(), ['analysis_attempts', 'analysis_input_hash', 'analysis_status',
    'created_at', 'deploy_attempted', 'deploy_status', 'phase', 'principal_id', 'run_fingerprint', 'run_id',
    'updated_at', 'verification_attempted', 'verification_status', 'version']);
  assert.equal(document.version, 1);
  assert.equal(document.run_fingerprint, dailyRunFingerprint(briefing));
  assert.equal(document.principal_id, principal.principal_id);
  assert.equal(document.analysis_attempts, 0);
  assert.equal(document.analysis_status, null);
  assert.equal(document.analysis_input_hash, null);
  assert.equal(document.deploy_attempted, false);
  assert.equal(document.verification_attempted, false);

  if (process.platform !== 'win32') {
    assert.equal(statSync(sessionFile(runId)).mode & 0o777, 0o600);
    assert.equal(statSync(join(home, 'data', 'run-sessions')).mode & 0o777, 0o700);
  }
  const directory = join(home, 'data', 'run-sessions');
  assert.deepEqual(readdirSync(directory).filter(name => name.includes('.tmp-')), []);
  assert.deepEqual(readdirSync(directory).filter(name => name.endsWith('.lock')), []);

  const second = openRunSession({ run_id: runId, report_date: REPORT_DATE, briefing, principal, signer });
  assert.equal(second.created, false);
  assert.equal(second.run_session_token, first.run_session_token);
  assert.equal(JSON.parse(readFileSync(sessionFile(runId), 'utf8')).created_at, document.created_at);
  assert.deepEqual(readdirSync(directory).filter(name => name.includes('.tmp-')), []);
});

test('an empty window opens as a completed run that cannot be claimed', () => {
  const runId = 'daily-run-session-empty';
  const briefing = briefingFor(runId, { emails: [], cursor: { start_exclusive: 0, end_inclusive: 0, committed: true } });
  const opened = openRunSession({ run_id: runId, report_date: REPORT_DATE, briefing, principal, signer });
  assert.equal(opened.phase, 'empty');
  assert.throws(() => claimStart({ run_session_token: opened.run_session_token, briefing, principal, signer }),
    { code: 'INVALID_ARGUMENT' });
});

test('claim moves opened to active exactly once', () => {
  const runId = 'daily-run-session-claim';
  const { briefing, opened, token } = openReady(runId);
  const claimed = claimStart({ run_session_token: token, briefing, principal, signer });
  assert.equal(claimed.run_id, runId);
  assert.equal(claimed.phase, 'active');
  assert.equal(JSON.parse(readFileSync(sessionFile(runId), 'utf8')).phase, 'active');
  assert.throws(() => claimStart({ run_session_token: token, briefing, principal, signer }),
    { code: 'IDEMPOTENCY_IN_PROGRESS' });
  assert.equal(JSON.parse(readFileSync(sessionFile(runId), 'utf8')).phase, 'active');
  assert.equal(opened.created, true);
});

test('a submission is claimed before the write and the same input cannot be resubmitted', () => {
  const runId = 'daily-run-session-submit';
  const { briefing, token } = openReady(runId);
  claimStart({ run_session_token: token, briefing, principal, signer });

  const first = recordSubmit({ run_session_token: token, input_hash: hash('first'), briefing, principal, signer });
  assert.equal(first.phase, 'active');
  assert.equal(first.analysis_attempts, 1);
  assert.equal(first.analysis_status, 'unknown');
  const document = JSON.parse(readFileSync(sessionFile(runId), 'utf8'));
  assert.equal(document.analysis_input_hash, hash('first'));

  assert.throws(() => recordSubmit({ run_session_token: token, input_hash: hash('first'), briefing, principal, signer }),
    { code: 'IDEMPOTENCY_CONFLICT' });
  // The guard digests the raw request without a prefix; both spellings name one input.
  assert.throws(() => recordSubmit({ run_session_token: token, input_hash: hash('first').slice('sha256:'.length),
    briefing, principal, signer }), { code: 'IDEMPOTENCY_CONFLICT' });

  const settled = settleSubmit({ run_session_token: token, status: 'rejected', briefing, principal, signer });
  assert.equal(settled.phase, 'active');
  assert.equal(settled.analysis_status, 'rejected');

  const corrected = recordSubmit({ run_session_token: token, input_hash: hash('corrected'), briefing, principal, signer });
  assert.equal(corrected.analysis_attempts, 2);
  const ready = settleSubmit({ run_session_token: token, status: 'ready', briefing, principal, signer });
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.analysis_status, 'ready');
  assert.throws(() => recordSubmit({ run_session_token: token, input_hash: hash('third'), briefing, principal, signer }),
    { code: 'IDEMPOTENCY_IN_PROGRESS' });
});

test('a third submission exceeds the repair budget and blocks the run', () => {
  const runId = 'daily-run-session-budget';
  const { briefing, token } = openReady(runId);
  claimStart({ run_session_token: token, briefing, principal, signer });
  for (const attempt of ['first', 'second']) {
    recordSubmit({ run_session_token: token, input_hash: hash(attempt), briefing, principal, signer });
    settleSubmit({ run_session_token: token, status: 'rejected', briefing, principal, signer });
  }
  assert.throws(() => recordSubmit({ run_session_token: token, input_hash: hash('third'), briefing, principal, signer }),
    { code: 'INVALID_ARGUMENT' });
  const document = JSON.parse(readFileSync(sessionFile(runId), 'utf8'));
  assert.equal(document.phase, 'blocked');
  assert.equal(document.analysis_attempts, 2);
  // The budget stays spent: a later attempt is refused by phase as well.
  assert.throws(() => recordSubmit({ run_session_token: token, input_hash: hash('fourth'), briefing, principal, signer }),
    { code: 'IDEMPOTENCY_IN_PROGRESS' });
});

test('deploy and verification each run once and settle their own status', () => {
  const runId = 'daily-run-session-deploy';
  const { briefing, token } = openReady(runId);
  claimStart({ run_session_token: token, briefing, principal, signer });
  recordSubmit({ run_session_token: token, input_hash: hash('attempt'), briefing, principal, signer });
  settleSubmit({ run_session_token: token, status: 'ready', briefing, principal, signer });

  const claimed = claimDeploy({ run_session_token: token, briefing, principal, signer });
  assert.equal(claimed.phase, 'deployed');
  assert.equal(claimed.deploy_status, 'unknown');
  assert.equal(recordDeploy({ run_session_token: token, status: 'ready', briefing, principal, signer }).deploy_status, 'ready');

  // A second claim degrades the recorded outcome: the repeated call may have
  // written remotely after the first one settled.
  assert.throws(() => claimDeploy({ run_session_token: token, briefing, principal, signer }),
    { code: 'IDEMPOTENCY_IN_PROGRESS' });
  assert.equal(JSON.parse(readFileSync(sessionFile(runId), 'utf8')).deploy_status, 'unknown');

  const verifying = claimVerification({ run_session_token: token, briefing, principal, signer });
  assert.equal(verifying.verification_status, 'unknown');
  const verified = recordVerification({ run_session_token: token, status: 'ready', briefing, principal, signer });
  assert.equal(verified.phase, 'verified');
  assert.equal(verified.verification_status, 'ready');
  assert.throws(() => claimVerification({ run_session_token: token, briefing, principal, signer }),
    { code: 'IDEMPOTENCY_IN_PROGRESS' });
  assert.throws(() => recordSubmit({ run_session_token: token, input_hash: hash('late'), briefing, principal, signer }),
    { code: 'IDEMPOTENCY_IN_PROGRESS' });
});

test('the token and the run document are bound to the run, its fingerprint and the principal', () => {
  const runId = 'daily-run-session-binding';
  const { briefing, token } = openReady(runId);
  const changed = briefingFor(runId, { emails: [{ ...briefing.emails[0], text: '请审核其他材料' }, briefing.emails[1]] });
  const otherRun = briefingFor('daily-run-session-binding-other');
  const otherPrincipal = { ...principal, principal_id: 'local_agent' };
  const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;

  assert.throws(() => claimStart({ run_session_token: token, briefing: changed, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => claimStart({ run_session_token: token, briefing: otherRun, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => claimStart({ run_session_token: token, briefing, principal: otherPrincipal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => claimStart({ run_session_token: tampered, briefing, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => claimStart({ run_session_token: token, briefing, principal, signer: createRuntimeSigner({
    keyPath: join(home, 'other-signing-key'), allowKeyCreation: true }) }), { code: 'SOURCE_NOT_AVAILABLE' });
  // A token for this run cannot open a second run's state.
  assert.throws(() => claimStart({ run_session_token: token, briefing: briefingFor('daily-other-run'), principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => readRunSession({ run_id: runId, run_session_token: token, briefing: changed, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => openRunSession({ run_id: runId, report_date: '2026-11-22', briefing, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  assert.equal(readRunSession({ run_id: runId, run_session_token: token, briefing, principal, signer }).phase, 'opened');
});

test('a held lock blocks the write and a stale lock is reclaimed', () => {
  const runId = 'daily-run-session-lock';
  const { briefing, token } = openReady(runId);
  const lock = `${sessionFile(runId)}.lock`;
  writeFileSync(lock, '', { mode: 0o600 });
  assert.throws(() => claimStart({ run_session_token: token, briefing, principal, signer }),
    { code: 'IDEMPOTENCY_IN_PROGRESS' });
  assert.equal(existsSync(lock), true);
  assert.equal(JSON.parse(readFileSync(sessionFile(runId), 'utf8')).phase, 'opened');

  const stale = new Date(Date.now() - 5 * 60 * 1000);
  utimesSync(lock, stale, stale);
  assert.equal(claimStart({ run_session_token: token, briefing, principal, signer }).phase, 'active');
  assert.equal(existsSync(lock), false);
});

test('a corrupt or unsafe state file fails closed and a missing one reads as absent', () => {
  const corruptRun = 'daily-run-session-corrupt';
  const corrupt = openReady(corruptRun);
  writeFileSync(sessionFile(corruptRun), '{not json');
  assert.throws(() => claimStart({ run_session_token: corrupt.token, briefing: corrupt.briefing, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  // Failing closed must not rewrite the damaged file into a plausible phase.
  assert.equal(readFileSync(sessionFile(corruptRun), 'utf8'), '{not json');
  assert.throws(() => readRunSession({ run_id: corruptRun }), { code: 'SOURCE_NOT_AVAILABLE' });

  const extraRun = 'daily-run-session-extra';
  const extra = openReady(extraRun);
  const unsafe = { ...JSON.parse(readFileSync(sessionFile(extraRun), 'utf8')), block_code: 'FORGED' };
  writeFileSync(sessionFile(extraRun), JSON.stringify(unsafe));
  assert.throws(() => claimStart({ run_session_token: extra.token, briefing: extra.briefing, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });

  assert.deepEqual(readRunSession({ run_id: 'daily-run-session-never-opened' }),
    { exists: false, run_id: 'daily-run-session-never-opened', phase: null });
  assert.throws(() => readRunSession({ run_id: '../escape' }), { code: 'INVALID_ARGUMENT' });
});

test('pipeline run-session opens, claims and reports state', async (t) => {
  const { dailyValueFixture } = await import('./helpers/daily-value-fixture.js');
  const fx = await dailyValueFixture(t);
  writeFileSync(join(fx.root, 'config.toml'), '[credentials]\naccount = "test"\n');
  const env = { ...process.env, HOME: fx.root, ZYMAIL_HOME: fx.root, NO_COLOR: '1' };
  const cli = (input) => spawnSync(process.execPath,
    ['bin/zy-mail.js', 'pipeline', 'run-session', '--input', '-', '--agent-json'],
    { env, input: JSON.stringify(input), encoding: 'utf8' });
  const runId = fx.briefing.run_id;
  const reportDate = fx.briefing.meta.date;
  const tamper = (token) => `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;

  const opened = cli({ action: 'open', run_id: runId, report_date: reportDate });
  assert.equal(opened.status, 0, opened.stderr);
  const openEnvelope = JSON.parse(opened.stdout);
  assert.equal(openEnvelope.code, 'PIPELINE_RUN_SESSION_OPENED');
  assert.equal(openEnvelope.data.created, true);
  assert.equal(openEnvelope.data.phase, 'opened');
  assert.equal(openEnvelope.side_effects.local_write, true);
  const token = openEnvelope.data.run_session_token;
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  const reopened = JSON.parse(cli({ action: 'open', run_id: runId, report_date: reportDate }).stdout);
  assert.equal(reopened.data.created, false);
  assert.equal(reopened.data.run_session_token, token);

  const state = JSON.parse(cli({ action: 'state', run_id: runId, run_session_token: token }).stdout);
  assert.equal(state.code, 'PIPELINE_RUN_SESSION_READY');
  assert.equal(state.data.exists, true);
  assert.equal(state.data.phase, 'opened');
  assert.equal(state.side_effects.local_write, false);

  const claimed = cli({ action: 'claim', run_session_token: token, stage: 'start' });
  assert.equal(claimed.status, 0, claimed.stderr);
  const claimEnvelope = JSON.parse(claimed.stdout);
  assert.equal(claimEnvelope.code, 'PIPELINE_RUN_SESSION_CLAIMED');
  assert.deepEqual(claimEnvelope.data.run_session,
    { phase: 'active', stage: 'start', attempts: 0, status: null });
  assert.equal(claimEnvelope.side_effects.local_write, true);

  const repeated = cli({ action: 'claim', run_session_token: token, stage: 'start' });
  assert.equal(repeated.status, 1);
  assert.equal(JSON.parse(repeated.stdout).code, 'IDEMPOTENCY_IN_PROGRESS');

  const foreign = cli({ action: 'claim', run_session_token: tamper(token), stage: 'start' });
  assert.equal(foreign.status, 1);
  assert.equal(JSON.parse(foreign.stdout).code, 'SOURCE_NOT_AVAILABLE');

  // The CLI rejects a claim without a handle before it touches the run file.
  const missing = cli({ action: 'claim', run_id: runId });
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).code, 'INVALID_ARGUMENT');
  assert.equal(JSON.parse(readFileSync(join(fx.root, 'data', 'run-sessions', `${runId}.json`), 'utf8')).phase, 'active');

  // Every later action is claimed before its side effect and settled after it,
  // and the CLI refuses a settlement that has no matching claim.
  const unsettled = cli({ action: 'settle', run_session_token: token, stage: 'verify', outcome: 'ok' });
  assert.equal(unsettled.status, 1);
  assert.equal(JSON.parse(unsettled.stdout).code, 'INVALID_ARGUMENT');

  const hash = 'a'.repeat(64);
  const submitted = JSON.parse(cli({ action: 'claim', run_session_token: token, stage: 'submit', input_hash: hash }).stdout);
  assert.equal(submitted.code, 'PIPELINE_RUN_SESSION_CLAIMED');
  assert.deepEqual(submitted.data.run_session,
    { phase: 'active', stage: 'submit', attempts: 1, status: 'unknown' });
  const identical = cli({ action: 'claim', run_session_token: token, stage: 'submit', input_hash: hash });
  assert.equal(identical.status, 1);
  assert.equal(JSON.parse(identical.stdout).code, 'IDEMPOTENCY_CONFLICT');
  const badSubmitOutcome = cli({ action: 'settle', run_session_token: token, stage: 'submit', outcome: 'sent_unverified' });
  assert.equal(badSubmitOutcome.status, 1);
  assert.equal(JSON.parse(badSubmitOutcome.stdout).code, 'INVALID_ARGUMENT');
  const accepted = JSON.parse(cli({ action: 'settle', run_session_token: token, stage: 'submit', outcome: 'ok' }).stdout);
  assert.equal(accepted.code, 'PIPELINE_RUN_SESSION_SETTLED');
  assert.deepEqual(accepted.data.run_session,
    { phase: 'ready', stage: 'submit', attempts: 1, status: 'ready' });

  const deployClaimed = JSON.parse(cli({ action: 'claim', run_session_token: token, stage: 'deploy' }).stdout);
  assert.deepEqual(deployClaimed.data.run_session,
    { phase: 'deployed', stage: 'deploy', attempts: 1, status: 'unknown' });
  const badDeployOutcome = cli({ action: 'settle', run_session_token: token, stage: 'deploy', outcome: 'rejected' });
  assert.equal(badDeployOutcome.status, 1);
  assert.equal(JSON.parse(badDeployOutcome.stdout).code, 'INVALID_ARGUMENT');
  const deploySettled = JSON.parse(cli({ action: 'settle', run_session_token: token, stage: 'deploy', outcome: 'ok' }).stdout);
  assert.deepEqual(deploySettled.data.run_session,
    { phase: 'deployed', stage: 'deploy', attempts: 1, status: 'ready' });

  const verifyClaimed = JSON.parse(cli({ action: 'claim', run_session_token: token, stage: 'verify' }).stdout);
  assert.deepEqual(verifyClaimed.data.run_session,
    { phase: 'deployed', stage: 'verify', attempts: 1, status: 'unknown' });
  for (const invalidOutcome of ['rejected', 'sent_unverified']) {
    const badVerifyOutcome = cli({ action: 'settle', run_session_token: token, stage: 'verify', outcome: invalidOutcome });
    assert.equal(badVerifyOutcome.status, 1);
    assert.equal(JSON.parse(badVerifyOutcome.stdout).code, 'INVALID_ARGUMENT');
  }
  const verified = JSON.parse(cli({ action: 'settle', run_session_token: token, stage: 'verify', outcome: 'ok' }).stdout);
  assert.deepEqual(verified.data.run_session,
    { phase: 'verified', stage: 'verify', attempts: 1, status: 'ready' });

  const finalState = JSON.parse(cli({ action: 'state', run_id: runId, run_session_token: token }).stdout);
  assert.equal(finalState.data.phase, 'verified');
  assert.equal(finalState.data.deployment_attempted, undefined);
  assert.equal(finalState.data.deploy_status, 'ready');
  assert.equal(finalState.data.verification_status, 'ready');
});

test('settling a deploy keeps sent_unverified instead of claiming ready', async (t) => {
  const { dailyValueFixture } = await import('./helpers/daily-value-fixture.js');
  const fx = await dailyValueFixture(t);
  writeFileSync(join(fx.root, 'config.toml'), '[credentials]\naccount = "test"\n');
  const env = { ...process.env, HOME: fx.root, ZYMAIL_HOME: fx.root, NO_COLOR: '1' };
  const cli = (input) => JSON.parse(spawnSync(process.execPath,
    ['bin/zy-mail.js', 'pipeline', 'run-session', '--input', '-', '--agent-json'],
    { env, input: JSON.stringify(input), encoding: 'utf8' }).stdout);
  const runId = fx.briefing.run_id;
  const token = cli({ action: 'open', run_id: runId, report_date: fx.briefing.meta.date }).data.run_session_token;
  cli({ action: 'claim', run_session_token: token, stage: 'start' });
  cli({ action: 'claim', run_session_token: token, stage: 'submit', input_hash: 'sha256:' + 'a'.repeat(64) });
  cli({ action: 'settle', run_session_token: token, stage: 'submit', outcome: 'ok' });
  // A deploy claim only opens once the analysis has settled ready.
  cli({ action: 'claim', run_session_token: token, stage: 'deploy' });

  // The server accepted the mail but the readback did not complete: the CLI is
  // the state source, so other hosts must see that, not a plain ready.
  const settled = cli({ action: 'settle', run_session_token: token, stage: 'deploy', outcome: 'sent_unverified' });
  assert.equal(settled.code, 'PIPELINE_RUN_SESSION_SETTLED');
  assert.equal(settled.data.run_session.status, 'sent_unverified');
  const state = cli({ action: 'state', run_id: runId, run_session_token: token });
  assert.equal(state.data.deploy_status, 'sent_unverified');
  assert.equal(state.data.verification_attempted, false);
});

test('pipeline run-session state answers without a mailbox database', () => {
  const isolated = mkdtempSync(join(tmpdir(), 'daily-run-session-cli-'));
  try {
    const result = spawnSync(process.execPath,
      ['bin/zy-mail.js', 'pipeline', 'run-session', '--input', '-', '--agent-json'],
      { env: { ...process.env, HOME: isolated, ZYMAIL_HOME: isolated, NO_COLOR: '1' },
        input: JSON.stringify({ action: 'state', run_id: 'daily-never-opened' }), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.code, 'PIPELINE_RUN_SESSION_READY');
    assert.equal(envelope.data.exists, false);
    assert.equal(envelope.side_effects.local_write, false);
    assert.equal(existsSync(join(isolated, 'data', 'mail.db')), false);
  } finally { rmSync(isolated, { recursive: true, force: true }); }
});
