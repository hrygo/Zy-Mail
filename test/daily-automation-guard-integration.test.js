import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { cleanupFixture, createCliFixture, insertInbound } from './helpers/cli-fixtures.js';

const root = resolve(import.meta.dirname, '..');
const guard = join(root, '.codex/hooks/zy-mail-daily-guard.mjs');
const cli = join(root, 'bin/zy-mail.js');
const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const session = 'daily-integration-session';

test('isolated nonempty daily is guarded until real local CLI deployment and verification complete', () => {
  const fx = createCliFixture();
  try {
    insertInbound(fx.db, { message_id: 'guard-integration@example.test', subject: 'Fixture', text_body: 'A synthetic daily message.', date: `${date}T08:00:00+08:00` });
    fx.db.close();
    const bin = join(fx.home, 'bin');
    const isolatedHome = join(fx.home, 'host');
    mkdirSync(bin, { recursive: true });
    mkdirSync(isolatedHome, { recursive: true });
    writeFileSync(join(fx.home, 'config.toml'), '[user]\nemail = "fixture@example.test"\n[hindsight]\nmode = "off"\n[obsidian]\ndaily_digest = false\n');
    const launcher = join(bin, 'zy-mail');
    writeFileSync(launcher, `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`);
    chmodSync(launcher, 0o755);
    const env = { HOME: isolatedHome, ZYMAIL_HOME: fx.home, ZYMAIL_HOME_DIR: fx.home, NODE_ENV: 'test',
      ZYMAIL_TEST_NOW: `${date}T09:00:00+08:00`, ZYMAIL_DAILY_GUARD_DIR: join(fx.home, 'guard'),
      PATH: `${bin}:/usr/bin:/bin`, TMPDIR: fx.home, TZ: 'Asia/Shanghai' };
    const execute = (program, args, input) => spawnSync(process.execPath, [program, ...args], {
      cwd: root, env, encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input), timeout: 30_000,
    });
    const hook = (event) => {
      const result = execute(guard, ['hook'], event);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const invoke = (program, args, input) => {
      const result = execute(program, args, input);
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
      return JSON.parse(result.stdout);
    };

    hook({ hook_event_name: 'UserPromptSubmit', session_id: session, prompt: 'Automation: ZyMail 邮件日报\nAutomation ID: zymail\nZYMAIL_DAILY_GUARD_V1\nfixture' });
    assert.equal(hook({ hook_event_name: 'Stop', session_id: session }).decision, 'block');
    const daily = invoke(guard, ['start', session]);
    assert.equal(daily.code, 'DAILY_BRIEFING_READY');
    assert.equal(daily.data.counts.total, 1);
    const runId = daily.data.run_id;
    assert.equal(invoke(guard, ['status', session]).deploy_attempted, false);
    assert.equal(hook({ hook_event_name: 'Stop', session_id: session }).decision, 'block');
    const pendingCheck = execute(guard, ['check-today']);
    assert.notEqual(pendingCheck.status, 0);
    assert.equal(JSON.parse(pendingCheck.stdout).status, 'incomplete');

    const evidenceOpenArgs = ['pipeline', 'evidence-open', '--input', '-', '--agent-json'];
    const evidenceOpenInput = { run_id: runId, report_date: daily.data.report_date };
    const opened = invoke(cli, evidenceOpenArgs, evidenceOpenInput);
    const evidenceSession = opened.data.evidence_session_ref;
    const read = invoke(cli, ['pipeline', 'evidence-read', '--input', '-', '--agent-json'], {
      run_id: runId, message_id: 'guard-integration@example.test', evidence_session: evidenceSession,
    });
    assert.match(read.data.receipt_ref, /^der_/);
    const handoff = invoke(cli, ['pipeline', 'analysis-read', '--input', '-', '--agent-json'], {
      run_id: runId, report_date: daily.data.report_date, section: 'handoff',
    }).data;
    assert.equal(handoff.has_more, false);
    assert.equal(handoff.summary.counts.total, 1);
    const messages = handoff.records.filter(record => record.kind === 'email').map(({ email }) => ({
      mail_index: email.mail_index, facts: ['A synthetic message exists.'], interpretation: 'No action is required.', action_state: 'none',
      knowledge_assessment: { decision: 'not_reusable', reason: 'Synthetic fixture.' },
    }));
    const semantic = { summary: 'Synthetic daily summary.', context_fingerprint: handoff.summary.context_fingerprint,
      connections: [], actions: [], knowledge_proposals: [], messages };
    const invalid = { run_id: runId, semantic: {
      ...semantic, messages: messages.map(message => ({ ...message, action_state: 'needs_evidence' })),
    } };
    const submitArgs = ['pipeline', 'analysis-submit', '--input', '-', '--agent-json'];
    const rejected = execute(cli, submitArgs, invalid);
    assert.equal(rejected.status, 1, rejected.stderr);
    const failure = JSON.parse(rejected.stdout);
    assert.equal(failure.code, 'INVALID_ARGUMENT');
    assert.equal(failure.retryable, false);
    assert.equal(failure.next_action.code, 'FIX_ANALYSIS_INPUT');
    assert.deepEqual(failure.data.validation_issues, [{
      path: '/semantic/messages/0/action_state', rule: 'enum',
      allowed_values: ['required', 'optional', 'none', 'unknown'],
    }]);
    assert.ok(Object.values(failure.side_effects).every(value => value === false));
    assert.equal(existsSync(daily.data.paths.analysis), false);
    assert.equal(existsSync(daily.data.paths.analysis_evidence), false);

    const guardedSubmit = ['submit', session];
    const [body, signature] = evidenceSession.split('.');
    const binding = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    binding.run_fingerprint = binding.run_fingerprint.replace(/.$/, last => last === 'a' ? 'b' : 'a');
    const changedBody = Buffer.from(JSON.stringify(binding)).toString('base64url');
    const request = { run_id: runId, semantic, evidence_session: `${changedBody}.${signature}`,
      receipt_refs: [read.data.receipt_ref] };
    const guardedRejection = execute(guard, guardedSubmit, request);
    assert.equal(guardedRejection.status, 1, guardedRejection.stderr);
    const rejectedEvidence = JSON.parse(guardedRejection.stdout);
    assert.equal(rejectedEvidence.code, 'INVALID_ARGUMENT', guardedRejection.stdout);
    assert.equal(rejectedEvidence.data.failure_stage, 'validate');
    assert.equal(rejectedEvidence.data.business_write_started, false);
    assert.equal(rejectedEvidence.data.retryable_repair, true);
    assert.deepEqual(rejectedEvidence.data.validation_issues, [{ path: '/evidence_session', rule: 'signature' }]);
    assert.ok(!guardedRejection.stdout.includes(request.evidence_session));
    assert.equal(existsSync(daily.data.paths.analysis), false);
    assert.equal(existsSync(daily.data.paths.analysis_evidence), false);
    const rejectedStatus = invoke(guard, ['status', session]);
    assert.equal(rejectedStatus.phase, 'active');
    assert.equal(rejectedStatus.analysis_status, 'rejected');
    assert.deepEqual(rejectedStatus.analysis_issue_paths, ['/evidence_session']);
    const correction = hook({ hook_event_name: 'Stop', session_id: session });
    assert.equal(correction.decision, 'block');
    assert.match(correction.reason, /INVALID_ARGUMENT/);
    assert.match(correction.reason, /evidence-open/);
    assert.notEqual(execute(guard, ['deploy', session]).status, 0);
    assert.notEqual(execute(guard, guardedSubmit, request).status, 0);
    assert.equal(invoke(guard, ['status', session]).analysis_attempts, 1);
    const reopened = invoke(cli, evidenceOpenArgs, evidenceOpenInput);
    assert.equal(reopened.data.evidence_session_ref, evidenceSession);
    assert.equal(invoke(guard, guardedSubmit, { ...request, evidence_session: reopened.data.evidence_session_ref }).code,
      'PIPELINE_ANALYSIS_ACCEPTED');
    const analyzed = invoke(guard, ['status', session]);
    assert.equal(analyzed.analysis_status, 'ready');
    assert.equal(analyzed.analysis_attempts, 2);
    assert.equal(analyzed.run_id, runId);
    assert.deepEqual(analyzed.analysis_issue_paths, []);
    assert.match(hook({ hook_event_name: 'Stop', session_id: session }).reason, /deploy/);
    assert.notEqual(execute(guard, guardedSubmit, { run_id: runId, semantic }).status, 0);
    const deploy = invoke(guard, ['deploy', session]);
    assert.equal(deploy.data.run_id, runId);
    assert.equal(deploy.data.steps.find((step) => step.name === 'obsidian').status, 'skipped');
    assert.equal(invoke(guard, ['status', session]).deploy_attempted, true);
    const verified = invoke(guard, ['verify', session]);
    assert.equal(verified.code, 'PIPELINE_VERIFICATION_READY');
    assert.equal(verified.data.ok, true);
    assert.equal(verified.data.run_id, runId);
    assert.ok(Number.isInteger(verified.data.verification_ms));
    assert.ok(verified.data.checks.length > 0);
    const timeline = invoke(cli, ['pipeline', 'timeline', '--run-id', runId, '--agent-json']).data;
    assert.equal(timeline.events.filter(event => event.event_name === 'daily_started').length, 1);
    assert.equal(timeline.events.filter(event => event.event_name === 'analysis_completed').length, 1);
    assert.ok(Object.values(timeline.timings).every(ms => Number.isInteger(ms) && ms >= 0));
    assert.equal(invoke(guard, ['status', session]).phase, 'verified');
    const finalCheck = invoke(guard, ['check-today']);
    assert.equal(finalCheck.status, 'locally_verified');
    assert.equal(finalCheck.sessions[0].run_id, runId);
    assert.deepEqual(hook({ hook_event_name: 'Stop', session_id: session }), {});
    assert.notEqual(execute(guard, ['deploy', session]).status, 0);
    assert.notEqual(execute(guard, ['verify', session]).status, 0);
  } finally { cleanupFixture(fx); }
});
