import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The session store defaults to `paths.data`, and `paths.js` resolves that at
// import time. Point the whole file at a throwaway ZYMAIL_HOME before any
// `src/` module is loaded.
const home = mkdtempSync(join(tmpdir(), 'daily-evidence-session-'));
process.env.HOME = home;
process.env.ZYMAIL_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { createRuntimeSigner } = await import('../src/knowledge/runtime.js');
const { dailyRunFingerprint, evidenceHash } = await import('../src/services/daily-source-context.js');
const { appendEvidenceReceipt, evidenceReceiptRef, evidenceSessionPath, listDailyEvidenceReceipts, openEvidenceSession,
  resolveEvidenceReceipts } = await import('../src/services/daily-evidence-session.js');
const { readDailyEvidence } = await import('../src/services/daily-evidence-read.js');

const RUN_ID = 'daily-1795395449171-88808-d62eb525';
const REPORT_DATE = '2026-11-23';
const principal = { principal_id: 'local_cli', capabilities: ['knowledge_read', 'knowledge_write'] };

const signer = createRuntimeSigner({ keyPath: join(home, 'signing-key'), allowKeyCreation: true });

function briefingFor(overrides = {}) {
  return {
    schema_version: 2,
    pipeline: 'daily',
    run_id: RUN_ID,
    generated_at: '2026-11-23T00:00:00.000Z',
    meta: { date: REPORT_DATE },
    cursor: { start_exclusive: 0, end_inclusive: 1, committed: true },
    emails: [{ mail_index: 1, message_id: 'm-1', api_mid: 'api-1', level: 'P1', subject: '材料审核',
      from: 'sender@example.test', text: '请审核材料', attachments: [] }],
    ...overrides,
  };
}

function signedReceipt(briefing, overrides = {}) {
  const text = String(briefing.emails[0].text ?? '');
  return signer.sign('daily-read-v1', {
    run_id: briefing.run_id,
    run_fingerprint: dailyRunFingerprint(briefing),
    principal_id: principal.principal_id,
    ref_id: 'mail:1',
    content_hash: evidenceHash(text),
    start: 0,
    end: Array.from(text).length,
    text_hash: evidenceHash(text),
    ...overrides,
  });
}

function sessionFile(runId = RUN_ID) {
  return join(home, 'data', 'evidence', `${runId}.json`);
}

test('openEvidenceSession is idempotent and keeps one private ledger per run', () => {
  const briefing = briefingFor();
  const first = openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer });
  assert.equal(first.run_id, RUN_ID);
  assert.equal(first.report_date, REPORT_DATE);
  assert.equal(first.created, true);
  assert.equal(first.receipts, 0);
  assert.equal(typeof first.evidence_session_ref, 'string');
  assert.ok(first.evidence_session_ref.length > 40);

  assert.equal(evidenceSessionPath(RUN_ID), sessionFile());
  const document = JSON.parse(readFileSync(sessionFile(), 'utf8'));
  assert.deepEqual(Object.keys(document).sort(), ['created_at', 'principal_id', 'receipts', 'run_fingerprint', 'run_id', 'version']);
  assert.equal(document.version, 1);
  assert.equal(document.run_id, RUN_ID);
  assert.equal(document.run_fingerprint, dailyRunFingerprint(briefing));
  assert.equal(document.principal_id, principal.principal_id);
  assert.deepEqual(document.receipts, {});
  if (process.platform !== 'win32') assert.equal(statSync(sessionFile()).mode & 0o777, 0o600);

  const second = openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer });
  assert.equal(second.created, false);
  assert.equal(second.evidence_session_ref, first.evidence_session_ref);
  assert.equal(JSON.parse(readFileSync(sessionFile(), 'utf8')).created_at, document.created_at);
  assert.deepEqual(readdirSync(join(home, 'data', 'evidence')).filter(name => name.includes('.tmp-')), []);
});

test('appendEvidenceReceipt stores the exact token and returns a stable short handle', () => {
  const briefing = briefingFor();
  const signed = signedReceipt(briefing);
  const opened = openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer });

  const appended = appendEvidenceReceipt({ evidence_session: opened.evidence_session_ref, signed_receipt: signed,
    briefing, principal, signer });
  assert.equal(appended.ref_id, 'mail:1');
  assert.match(appended.receipt_ref, /^der_[A-Za-z0-9_-]{22}$/);
  assert.equal(appended.appended, true);
  assert.equal(appended.receipt_ref, evidenceReceiptRef(signed));
  assert.equal(JSON.parse(readFileSync(sessionFile(), 'utf8')).receipts['mail:1'], signed);

  const repeated = appendEvidenceReceipt({ evidence_session: opened.evidence_session_ref, signed_receipt: signed,
    briefing, principal, signer });
  assert.equal(repeated.appended, false);
  assert.equal(repeated.receipt_ref, appended.receipt_ref);

  const reloaded = openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer });
  assert.equal(reloaded.created, false);
  assert.equal(reloaded.receipts, 1);
  assert.deepEqual(resolveEvidenceReceipts({ evidence_session: reloaded.evidence_session_ref,
    receipt_refs: [appended.receipt_ref], briefing, principal, signer }), [signed]);
});

test('a session handle is bound to the run, its fingerprint and the local principal', () => {
  const briefing = briefingFor();
  const opened = openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer });
  const signed = signedReceipt(briefing);
  const otherPrincipal = { ...principal, principal_id: 'local_agent' };
  const otherRun = briefingFor({ run_id: 'daily-other-run' });
  const changedText = briefingFor({ emails: [{ ...briefing.emails[0], text: '请审核其他材料' }] });

  assert.throws(() => appendEvidenceReceipt({ evidence_session: opened.evidence_session_ref, signed_receipt: signed,
    briefing, principal: otherPrincipal, signer }), { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => appendEvidenceReceipt({ evidence_session: opened.evidence_session_ref, signed_receipt: signed,
    briefing: changedText, principal, signer }), { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => appendEvidenceReceipt({ evidence_session: opened.evidence_session_ref, signed_receipt: signed,
    briefing: otherRun, principal, signer }), { code: 'SOURCE_NOT_AVAILABLE' });
  const tampered = `${opened.evidence_session_ref.slice(0, -1)}${opened.evidence_session_ref.endsWith('A') ? 'B' : 'A'}`;
  assert.throws(() => appendEvidenceReceipt({ evidence_session: tampered, signed_receipt: signed,
    briefing, principal, signer }), { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => appendEvidenceReceipt({ evidence_session: opened.evidence_session_ref,
    signed_receipt: signedReceipt(briefing, { run_id: 'daily-somewhere-else' }), briefing, principal, signer }),
  { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => openEvidenceSession({ run_id: RUN_ID, report_date: '2026-11-22', briefing, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => openEvidenceSession({ run_id: RUN_ID, report_date: '2026-11-23', briefing: changedText,
    principal, signer }), { code: 'SOURCE_NOT_AVAILABLE' });
});

test('concurrent opens and appends keep one ledger and merge disjoint ranges', () => {
  const briefing = briefingFor();
  const opened = openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer });
  const other = openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer });
  assert.equal(other.evidence_session_ref, opened.evidence_session_ref);

  const attachment = signer.sign('daily-read-v1', {
    run_id: RUN_ID, run_fingerprint: dailyRunFingerprint(briefing), principal_id: principal.principal_id,
    ref_id: 'attachment:2454', content_hash: evidenceHash('xlsx text'), start: 0, end: 9, text_hash: evidenceHash('xlsx text'),
  });
  const mailSigned = signedReceipt(briefing);
  const mail = appendEvidenceReceipt({ evidence_session: opened.evidence_session_ref, signed_receipt: mailSigned,
    briefing, principal, signer });
  const file = appendEvidenceReceipt({ evidence_session: other.evidence_session_ref, signed_receipt: attachment,
    briefing, principal, signer });
  assert.notEqual(file.receipt_ref, mail.receipt_ref);
  const resolved = resolveEvidenceReceipts({ evidence_session: opened.evidence_session_ref,
    receipt_refs: [file.receipt_ref, mail.receipt_ref, file.receipt_ref], briefing, principal, signer });
  assert.deepEqual(resolved, [attachment, mailSigned]);
  assert.throws(() => resolveEvidenceReceipts({ evidence_session: opened.evidence_session_ref,
    receipt_refs: ['der_AAAAAAAAAAAAAAAAAAAAAA'], briefing, principal, signer }), { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => resolveEvidenceReceipts({ evidence_session: opened.evidence_session_ref,
    receipt_refs: ['not-a-handle'], briefing, principal, signer }), { code: 'INVALID_ARGUMENT' });
});

test('a later segment preserves the earlier receipt for the same source', () => {
  const briefing = briefingFor({ run_id: 'daily-multiple-ranges' });
  const opened = openEvidenceSession({ run_id: briefing.run_id, report_date: REPORT_DATE, briefing, principal, signer });
  const args = { evidence_session: opened.evidence_session_ref, briefing, principal, signer };
  const first = signedReceipt(briefing, { start: 0, end: 2, text_hash: evidenceHash('请审') });
  const second = signedReceipt(briefing, { start: 2, end: 5, text_hash: evidenceHash('核材料') });
  const a = appendEvidenceReceipt({ ...args, signed_receipt: first });
  const b = appendEvidenceReceipt({ ...args, signed_receipt: second });
  assert.notEqual(a.receipt_ref, b.receipt_ref);
  assert.equal(appendEvidenceReceipt({ ...args, signed_receipt: second }).appended, false);
  assert.deepEqual(resolveEvidenceReceipts({ ...args, receipt_refs: [a.receipt_ref, b.receipt_ref] }), [first, second]);
});

test('changed extracted text requires a fresh first page even when the raw file hash matches', () => {
  const briefing = briefingFor({ run_id: 'daily-local-text-change' });
  const opened = openEvidenceSession({ run_id: briefing.run_id, report_date: REPORT_DATE, briefing, principal, signer });
  const args = { evidence_session: opened.evidence_session_ref, briefing, principal, signer, replacePriorAttachmentObservation: true };
  const observation = { ref_id: 'attachment:42', source_observation: { kind: 'local_parse', raw_sha256: 'a'.repeat(64) } };
  const oldFirst = signedReceipt(briefing, { ...observation, end: 2, content_hash: evidenceHash('甲乙丙丁'), text_hash: evidenceHash('甲乙') });
  const old = appendEvidenceReceipt({ ...args, signed_receipt: oldFirst });
  const newText = { ...observation, content_hash: evidenceHash('甲丁丙乙') };
  const newTail = signedReceipt(briefing, { ...newText, start: 2, end: 4, text_hash: evidenceHash('丙乙') });
  assert.throws(() => appendEvidenceReceipt({ ...args, signed_receipt: newTail }), {
    code: 'SOURCE_NOT_AVAILABLE', details: { reason_code: 'ATTACHMENT_CHANGED_AFTER_READ', attachment_id: 42 },
  });
  assert.deepEqual(resolveEvidenceReceipts({ ...args, receipt_refs: [old.receipt_ref] }), [oldFirst]);
  const newFirst = signedReceipt(briefing, { ...newText, end: 2, text_hash: evidenceHash('甲丁') });
  appendEvidenceReceipt({ ...args, signed_receipt: newFirst });
  assert.throws(() => resolveEvidenceReceipts({ ...args, receipt_refs: [old.receipt_ref] }), { code: 'SOURCE_NOT_AVAILABLE' });
  assert.equal(appendEvidenceReceipt({ ...args, signed_receipt: newTail }).appended, true);
});

test('the ledger is bounded and rejects a corrupt or unsafe record', () => {
  const briefing = briefingFor();
  const created = openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer });
  const receipts = {};
  for (let index = 1; index <= 256; index += 1) receipts[`mail:${index}`] = `body.${'sig'}`;
  receipts['mail:1'] = signedReceipt(briefing);
  const full = { version: 1, run_id: RUN_ID, run_fingerprint: dailyRunFingerprint(briefing),
    principal_id: principal.principal_id, created_at: new Date().toISOString(), receipts };
  writeFileSync(sessionFile(), JSON.stringify(full));
  assert.throws(() => appendEvidenceReceipt({ evidence_session: created.evidence_session_ref,
    signed_receipt: signedReceipt(briefing, { ref_id: 'attachment:9' }), briefing, principal, signer }),
  { code: 'INVALID_ARGUMENT' });
  // Repeating the same signed range remains idempotent even at the cap.
  assert.equal(appendEvidenceReceipt({ evidence_session: created.evidence_session_ref, signed_receipt: signedReceipt(briefing),
    briefing, principal, signer }).ref_id, 'mail:1');

  const tooMany = { ...full, receipts: { ...receipts, 'mail:257': 'body.sig' } };
  writeFileSync(sessionFile(), JSON.stringify(tooMany));
  assert.throws(() => openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  writeFileSync(sessionFile(), JSON.stringify({ ...full, receipts: { 'mail:1': 42 } }));
  assert.throws(() => resolveEvidenceReceipts({ evidence_session: created.evidence_session_ref,
    receipt_refs: [evidenceReceiptRef('body.sig')], briefing, principal, signer }), { code: 'SOURCE_NOT_AVAILABLE' });
  writeFileSync(sessionFile(), '{not json');
  assert.throws(() => openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer }),
    { code: 'SOURCE_NOT_AVAILABLE' });
  rmSync(sessionFile());
  assert.throws(() => appendEvidenceReceipt({ evidence_session: created.evidence_session_ref,
    signed_receipt: signedReceipt(briefing), briefing, principal, signer }), { code: 'SOURCE_NOT_AVAILABLE' });
  assert.throws(() => evidenceSessionPath('../../escape'), { code: 'INVALID_ARGUMENT' });
});

test('a resolved receipt still verifies in daily submission evidence', async (t) => {
  const { dailyValueFixture } = await import('./helpers/daily-value-fixture.js');
  const { submitDailyAnalysis } = await import('../src/services/daily-analysis-submission.js');
  const { createLocalCliPrincipal } = await import('../src/knowledge/policy.js');
  const fx = await dailyValueFixture(t);
  const fixturePrincipal = createLocalCliPrincipal();
  const briefing = fx.briefing;
  const read = readDailyEvidence({ db: fx.db, input: { run_id: briefing.run_id, message_id: 'm-action' },
    principal: fixturePrincipal, signer: fx.runtime.signer, runContext: { briefing } });
  assert.ok(read.read_receipt);

  const session = openEvidenceSession({ run_id: briefing.run_id, report_date: briefing.meta.date, briefing,
    principal: fixturePrincipal, signer: fx.runtime.signer, root: fx.runtimePaths.data });
  const appended = appendEvidenceReceipt({ evidence_session: session.evidence_session_ref, signed_receipt: read.read_receipt,
    briefing, principal: fixturePrincipal, signer: fx.runtime.signer, root: fx.runtimePaths.data });
  const resolved = resolveEvidenceReceipts({ evidence_session: session.evidence_session_ref,
    receipt_refs: [appended.receipt_ref], briefing, principal: fixturePrincipal, signer: fx.runtime.signer,
    root: fx.runtimePaths.data });
  assert.deepEqual(resolved, [read.read_receipt]);

  const result = submitDailyAnalysis({ db: fx.db, analysis: fx.analysis, principal: fixturePrincipal, signer: fx.runtime.signer,
    context: fx.context, pages: fx.context.pages, pack: fx.pack, read_receipts: resolved,
    runContext: { briefing, accountNamespace: 'test' }, trustPolicyService: fx.policy,
    analysisPath: join(fx.runtimePaths.data, 'session-analysis.json'),
    evidencePath: join(fx.runtimePaths.data, 'session-evidence.json') });
  assert.equal(result.analysis_contract, 'agent-analysis-v2');
  const evidence = JSON.parse(readFileSync(join(fx.runtimePaths.data, 'session-evidence.json'), 'utf8'));
  const mailRef = evidence.refs.find(ref => ref.ref_id === read.evidence_ref);
  // One range comes from the committed briefing text, the resolved receipt adds
  // the second; both describe the same read window.
  assert.equal(mailRef.read_ranges.length, 2);
  assert.deepEqual(mailRef.read_ranges[1], { start: 0, end: Array.from(read.text).length, text: read.text });
});

test('pipeline evidence-open returns the handle and records analysis_started once', async (t) => {  const { dailyValueFixture } = await import('./helpers/daily-value-fixture.js');
  const fx = await dailyValueFixture(t);
  const input = JSON.stringify({ run_id: fx.briefing.run_id, report_date: fx.briefing.meta.date });
  const run = () => spawnSync(process.execPath, ['bin/zy-mail.js', 'pipeline', 'evidence-open', '--input', '-', '--agent-json'],
    { env: { ...process.env, HOME: fx.root, ZYMAIL_HOME: fx.root, NO_COLOR: '1' }, input, encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const envelope = JSON.parse(first.stdout);
  assert.equal(envelope.code, 'PIPELINE_EVIDENCE_SESSION_READY');
  assert.equal(envelope.data.run_id, fx.briefing.run_id);
  assert.equal(envelope.data.report_date, fx.briefing.meta.date);
  assert.equal(envelope.data.analysis_started_recorded, true);
  assert.equal(envelope.data.created, true);
  assert.equal(envelope.side_effects.local_write, true);
  assert.equal(JSON.parse(readFileSync(join(fx.root, 'data', 'evidence', `${fx.briefing.run_id}.json`), 'utf8')).version, 1);

  const second = run();
  assert.equal(second.status, 0, second.stderr);
  const replay = JSON.parse(second.stdout);
  assert.equal(replay.data.evidence_session_ref, envelope.data.evidence_session_ref);
  assert.equal(replay.data.created, false);
  assert.equal(replay.data.analysis_started_recorded, false);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS count FROM pipeline_run_events WHERE run_id=? AND event_name=?')
    .get(fx.briefing.run_id, 'analysis_started').count, 1);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_run_events WHERE run_id=? AND event_name='analysis_started'")
    .get(fx.briefing.run_id).count, 1);
});

test('pipeline analysis-submit resolves session handles and rejects an unknown one before writing', async (t) => {
  const { dailyValueFixture } = await import('./helpers/daily-value-fixture.js');
  const { createLocalCliPrincipal } = await import('../src/knowledge/policy.js');
  const fx = await dailyValueFixture(t);
  // The fixture signs daily-source refs for account "test"; the CLI reads the
  // same namespace from config so both halves describe one run.
  writeFileSync(join(fx.root, 'config.toml'), '[credentials]\naccount = "test"\n');
  const cliPrincipal = createLocalCliPrincipal();
  const briefing = fx.briefing;
  const read = readDailyEvidence({ db: fx.db, input: { run_id: briefing.run_id, message_id: 'm-action' },
    principal: cliPrincipal, signer: fx.runtime.signer, runContext: { briefing } });
  const session = openEvidenceSession({ run_id: briefing.run_id, report_date: briefing.meta.date, briefing,
    principal: cliPrincipal, signer: fx.runtime.signer, root: fx.runtimePaths.data });
  const appended = appendEvidenceReceipt({ evidence_session: session.evidence_session_ref, signed_receipt: read.read_receipt,
    briefing, principal: cliPrincipal, signer: fx.runtime.signer, root: fx.runtimePaths.data });
  const submit = (extra) => spawnSync(process.execPath, ['bin/zy-mail.js', 'pipeline', 'analysis-submit', '--input', '-', '--agent-json'],
    { env: { ...process.env, HOME: fx.root, ZYMAIL_HOME: fx.root, NO_COLOR: '1', }, encoding: 'utf8',
      input: JSON.stringify({ run_id: briefing.run_id, analysis: fx.analysis,
        evidence_session: session.evidence_session_ref, ...extra }) });

  const analysisBefore = statSync(fx.runtimePaths.agentAnalysis).mtimeMs;
  const evidenceBefore = statSync(fx.runtimePaths.analysisEvidence).mtimeMs;
  const rejected = submit({ receipt_refs: ['der_AAAAAAAAAAAAAAAAAAAAAA'] });
  const rejectedEnvelope = JSON.parse(rejected.stdout);
  assert.equal(rejectedEnvelope.code, 'SOURCE_NOT_AVAILABLE');
  assert.equal(rejectedEnvelope.data.failure_stage, 'validate');
  assert.equal(rejectedEnvelope.data.business_write_started, false);
  assert.equal(rejectedEnvelope.data.retryable_repair, false);
  const keyPath = join(fx.runtimePaths.workspaceCache, 'knowledge-signing-key');
  const movedKey = join(fx.runtimePaths.workspaceCache, 'fixture-signing-key-backup');
  renameSync(keyPath, movedKey);
  try {
    const unavailable = submit({ receipt_refs: [appended.receipt_ref] });
    assert.equal(unavailable.status, 1, unavailable.stderr);
    const envelope = JSON.parse(unavailable.stdout);
    assert.equal(envelope.code, 'SOURCE_NOT_AVAILABLE');
    assert.equal(envelope.data.reason_code, 'EVIDENCE_SIGNER_UNAVAILABLE');
    assert.equal(envelope.data.retryable_repair, false);
  } finally {
    renameSync(movedKey, keyPath);
  }
  assert.equal(statSync(fx.runtimePaths.agentAnalysis).mtimeMs, analysisBefore);
  assert.equal(statSync(fx.runtimePaths.analysisEvidence).mtimeMs, evidenceBefore);

  const accepted = submit({ receipt_refs: [appended.receipt_ref] });
  const acceptedEnvelope = JSON.parse(accepted.stdout);
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.equal(acceptedEnvelope.code, 'PIPELINE_ANALYSIS_ACCEPTED');
  const evidence = JSON.parse(readFileSync(fx.runtimePaths.analysisEvidence, 'utf8'));
  const mailRef = evidence.refs.find(ref => ref.ref_id === read.evidence_ref);
  assert.equal(mailRef.read_ranges.length, 2);
});

test('a merged receipt list past the cap fails as a repairable input error', async (t) => {
  const { dailyValueFixture } = await import('./helpers/daily-value-fixture.js');
  const { createLocalCliPrincipal } = await import('../src/knowledge/policy.js');
  const fx = await dailyValueFixture(t);
  writeFileSync(join(fx.root, 'config.toml'), '[credentials]\naccount = "test"\n');
  const cliPrincipal = createLocalCliPrincipal();
  const briefing = fx.briefing;
  const read = readDailyEvidence({ db: fx.db, input: { run_id: briefing.run_id, message_id: 'm-action' },
    principal: cliPrincipal, signer: fx.runtime.signer, runContext: { briefing } });
  const session = openEvidenceSession({ run_id: briefing.run_id, report_date: briefing.meta.date, briefing,
    principal: cliPrincipal, signer: fx.runtime.signer, root: fx.runtimePaths.data });
  const appended = appendEvidenceReceipt({ evidence_session: session.evidence_session_ref, signed_receipt: read.read_receipt,
    briefing, principal: cliPrincipal, signer: fx.runtime.signer, root: fx.runtimePaths.data });
  const analysisBefore = statSync(fx.runtimePaths.agentAnalysis).mtimeMs;
  // 64 direct receipts plus one resolved ref is schema-legal per field but 65 merged.
  const submit = spawnSync(process.execPath, ['bin/zy-mail.js', 'pipeline', 'analysis-submit', '--input', '-', '--agent-json'],
    { env: { ...process.env, HOME: fx.root, ZYMAIL_HOME: fx.root, NO_COLOR: '1' }, encoding: 'utf8',
      input: JSON.stringify({ run_id: briefing.run_id, analysis: fx.analysis,
        evidence_session: session.evidence_session_ref, receipt_refs: [appended.receipt_ref],
        read_receipts: Array.from({ length: 64 }, () => 'zz') }) });
  const envelope = JSON.parse(submit.stdout);
  assert.equal(envelope.code, 'INVALID_ARGUMENT', submit.stdout + submit.stderr);
  assert.equal(envelope.data.failure_stage, 'validate');
  assert.equal(envelope.data.business_write_started, false);
  assert.equal(envelope.data.retryable_repair, true);
  assert.deepEqual(envelope.data.validation_issues, [{ path: '/read_receipts', rule: 'maxItems' }]);
  assert.equal(envelope.retryable, false, 'a repaired input needs a new request, not a rerun');
  assert.equal(envelope.next_action?.code, 'FIX_ANALYSIS_INPUT');
  assert.equal(statSync(fx.runtimePaths.agentAnalysis).mtimeMs, analysisBefore);
});

test('pipeline evidence-read stores the receipt and returns only receipt_ref', async (t) => {
  const { dailyValueFixture } = await import('./helpers/daily-value-fixture.js');
  const { createLocalCliPrincipal } = await import('../src/knowledge/policy.js');
  const fx = await dailyValueFixture(t);
  const cliPrincipal = createLocalCliPrincipal();
  const session = openEvidenceSession({ run_id: fx.briefing.run_id, report_date: fx.briefing.meta.date,
    briefing: fx.briefing, principal: cliPrincipal, signer: fx.runtime.signer, root: fx.runtimePaths.data });
  const read = spawnSync(process.execPath, ['bin/zy-mail.js', 'pipeline', 'evidence-read', '--input', '-', '--agent-json'],
    { env: { ...process.env, HOME: fx.root, ZYMAIL_HOME: fx.root, NO_COLOR: '1' }, encoding: 'utf8',
      input: JSON.stringify({ run_id: fx.briefing.run_id, message_id: 'm-action',
        evidence_session: session.evidence_session_ref }) });
  assert.equal(read.status, 0, read.stderr);
  const envelope = JSON.parse(read.stdout);
  assert.equal(envelope.code, 'PIPELINE_CONTEXT_READY');
  assert.match(envelope.data.receipt_ref, /^der_[A-Za-z0-9_-]{22}$/);
  assert.equal(Object.hasOwn(envelope.data, 'read_receipt'), false);
  assert.equal(envelope.side_effects.local_write, true);
  const stored = JSON.parse(readFileSync(join(fx.root, 'data', 'evidence', `${fx.briefing.run_id}.json`), 'utf8'));
  assert.deepEqual(Object.keys(stored.receipts), ['mail:2']);

  // Without a session the legacy receipt is returned unchanged.
  const legacy = spawnSync(process.execPath, ['bin/zy-mail.js', 'pipeline', 'evidence-read', '--input', '-', '--agent-json'],
    { env: { ...process.env, HOME: fx.root, ZYMAIL_HOME: fx.root, NO_COLOR: '1' }, encoding: 'utf8',
      input: JSON.stringify({ run_id: fx.briefing.run_id, message_id: 'm-action' }) });
  const legacyEnvelope = JSON.parse(legacy.stdout);
  assert.equal(typeof legacyEnvelope.data.read_receipt, 'string');
  assert.equal(Object.hasOwn(legacyEnvelope.data, 'receipt_ref'), false);
  assert.equal(legacyEnvelope.side_effects.local_write, false);
});

test('a concurrent append reports busy and a stale lock is reclaimed', () => {
  const briefing = briefingFor();
  const { evidence_session_ref } = openEvidenceSession({
    run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer,
  });
  const path = evidenceSessionPath(RUN_ID);
  const lock = `${path}.lock`;
  writeFileSync(lock, '');
  const receipt = signedReceipt(briefing, { ref_id: 'mail:77' });
  assert.throws(() => appendEvidenceReceipt({
    evidence_session: evidence_session_ref, signed_receipt: receipt, briefing, principal, signer,
  }), (error) => error?.code === 'IDEMPOTENCY_IN_PROGRESS');
  const past = new Date(Date.now() - 120_000);
  utimesSync(lock, past, past);
  const result = appendEvidenceReceipt({
    evidence_session: evidence_session_ref, signed_receipt: receipt, briefing, principal, signer,
  });
  assert.equal(typeof result.receipt_ref, 'string');
  assert.equal(existsSync(lock), false);
});

test('opening a session prunes evidence files older than the daily window', () => {
  const briefing = briefingFor();
  const directory = dirname(evidenceSessionPath(RUN_ID));
  mkdirSync(directory, { recursive: true });
  const stale = join(directory, 'daily-1700000000000-00000-aaaaaaa.json');
  writeFileSync(stale, '{"version":1}');
  const past = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  utimesSync(stale, past, past);
  openEvidenceSession({ run_id: RUN_ID, report_date: REPORT_DATE, briefing, principal, signer });
  assert.equal(existsSync(stale), false);
});

test('a stale lock that cannot be reclaimed reports busy instead of a raw EEXIST', () => {
  const runId = 'daily-1795395449171-88808-stale01';
  const briefing = briefingFor({ run_id: runId });
  const path = evidenceSessionPath(runId);
  mkdirSync(dirname(path), { recursive: true });
  // A directory at the lock path stands in for a reclaim that loses the race:
  // unlink fails, and the second acquire must surface the busy contract.
  const lock = `${path}.lock`;
  mkdirSync(lock);
  const past = new Date(Date.now() - 5 * 60 * 1000);
  utimesSync(lock, past, past);
  try {
    assert.throws(() => openEvidenceSession({ run_id: runId, report_date: REPORT_DATE, briefing, principal, signer }),
      { code: 'IDEMPOTENCY_IN_PROGRESS' });
    assert.equal(existsSync(path), false);
  } finally { rmSync(lock, { recursive: true, force: true }); }
});

test('evidence-open rejects duplicate JSON keys before writing any state', () => {
  const envelope = JSON.parse(spawnSync(process.execPath,
    ['bin/zy-mail.js', 'pipeline', 'evidence-open', '--input', '-', '--agent-json'],
    { env: { ...process.env, HOME: home, ZYMAIL_HOME: home, NO_COLOR: '1' }, encoding: 'utf8',
      input: '{"run_id":"daily-1795395449171-88808-dup001","run_id":"daily-1795395449171-88808-dup002","report_date":"2026-11-23"}' }).stdout);
  assert.equal(envelope.code, 'INVALID_ARGUMENT');
  assert.equal(envelope.side_effects.local_write, false);
  assert.equal(existsSync(evidenceSessionPath('daily-1795395449171-88808-dup002')), false);
});

test('session creation runs inside the lock callback, not after it', async () => {
  // The race window is too narrow to reproduce from outside, so pin the shape:
  // create must sit inside withSessionLock, where a foreign append cannot interleave.
  const source = readFileSync(new URL('../src/services/daily-evidence-session.js', import.meta.url), 'utf8');
  const open = source.slice(source.indexOf('export function openEvidenceSession'));
  const marker = open.indexOf('withSessionLock(path,');
  const create = open.indexOf('writeSessionFile(path,');
  assert.ok(marker > 0 && create > marker, 'creation must follow the lock acquisition');
  assert.ok(open.slice(marker, create).includes('() => {'),
    'creation must run inside the lock callback, not after it returns');
});

test('concurrent opens from separate processes keep every appended receipt', async () => {
  const briefing = briefingFor();
  const repo = new URL('../', import.meta.url);
  const child = join(home, 'open-and-append.mjs');
  writeFileSync(child, `
const { join } = await import('node:path');
const { createRuntimeSigner } = await import(${JSON.stringify(new URL('../src/knowledge/runtime.js', import.meta.url).href)});
const { dailyRunFingerprint } = await import(${JSON.stringify(new URL('../src/services/daily-source-context.js', import.meta.url).href)});
const { openEvidenceSession, appendEvidenceReceipt } = await import(${JSON.stringify(new URL('../src/services/daily-evidence-session.js', import.meta.url).href)});
const briefing = JSON.parse(process.env.ZY_BRIEFING);
const principal = { principal_id: 'local_cli', capabilities: ['knowledge_read', 'knowledge_write'] };
const signer = createRuntimeSigner({ keyPath: join(process.env.ZYMAIL_HOME, 'signing-key'), allowKeyCreation: true });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const retry = async (fn) => {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try { return fn(); } catch (error) {
      if (error.code !== 'IDEMPOTENCY_IN_PROGRESS') throw error;
      await wait(25);
    }
  }
  throw new Error('lock never released');
};
const ref_id = 'attachment:' + process.env.ZY_REF;
const opened = await retry(() => openEvidenceSession({ run_id: briefing.run_id, report_date: ${JSON.stringify(REPORT_DATE)}, briefing, principal, signer }));
const signed = signer.sign('daily-read-v1', { run_id: briefing.run_id,
  run_fingerprint: dailyRunFingerprint(briefing), principal_id: principal.principal_id, ref_id });
await retry(() => appendEvidenceReceipt({ evidence_session: opened.evidence_session_ref, signed_receipt: signed, briefing, principal, signer }));
process.stdout.write('ok');
`, 'utf8');
  // A fresh run id keeps this case away from the other tests' ledger.
  const runId = 'daily-1795395449171-88808-race01';
  const raceBriefing = briefingFor({ run_id: runId });
  const total = 6;
  const results = await Promise.all(Array.from({ length: total }, (_, index) => new Promise((resolve) => {
    const proc = spawn(process.execPath, [child], { env: { ...process.env, HOME: home, ZYMAIL_HOME: home,
      ZY_BRIEFING: JSON.stringify(raceBriefing), ZY_REF: String(9000 + index) }, cwd: repo });
    let out = ''; let err = '';
    proc.stdout.on('data', (chunk) => { out += chunk; });
    proc.stderr.on('data', (chunk) => { err += chunk; });
    proc.on('close', (code) => resolve({ code, out, err }));
  })));
  for (const result of results) assert.equal(result.code, 0, result.err);
  const document = JSON.parse(readFileSync(evidenceSessionPath(runId), 'utf8'));
  assert.equal(Object.keys(document.receipts).length, total);
  for (let index = 0; index < total; index += 1)
    assert.ok(document.receipts[`attachment:${9000 + index}`], `attachment:${9000 + index} was lost`);
});

test('evidence-open rejects an empty window without creating a session or recording analysis_started', async () => {
  const emptyRunId = 'daily-1795395449171-88808-empty01';
  const emptyBriefing = briefingFor({ run_id: emptyRunId, emails: [] });
  assert.throws(() => openEvidenceSession({ run_id: emptyRunId, report_date: REPORT_DATE,
    briefing: emptyBriefing, principal, signer }), { code: 'INVALID_ARGUMENT' });
  assert.equal(existsSync(evidenceSessionPath(emptyRunId)), false);

  const { createCliFixture, cleanupFixture } = await import('./helpers/cli-fixtures.js');
  const fixture = createCliFixture();
  try {
    writeFileSync(join(fixture.home, 'config.toml'), '[user]\nemail = "me@example.test"\n[hindsight]\nmode = "off"\n');
    fixture.db.close();
    const env = { ...process.env, HOME: fixture.home, ZYMAIL_HOME: fixture.home, NODE_ENV: 'test',
      NO_COLOR: '1', ZYMAIL_TEST_NOW: `${REPORT_DATE}T10:00:00+08:00` };
    const daily = spawnSync(process.execPath, ['bin/zy-mail.js', 'daily', REPORT_DATE, '--agent-json'],
      { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(daily.status, 0, daily.stderr);
    const runId = JSON.parse(daily.stdout).data.run_id;
    const open = spawnSync(process.execPath, ['bin/zy-mail.js', 'pipeline', 'evidence-open', '--input', '-', '--agent-json'],
      { env, encoding: 'utf8', input: JSON.stringify({ run_id: runId, report_date: REPORT_DATE }) });
    const envelope = JSON.parse(open.stdout);
    assert.equal(envelope.code, 'INVALID_ARGUMENT', open.stdout + open.stderr);
    assert.equal(existsSync(join(fixture.data, 'evidence', `${runId}.json`)), false);
    const { createDatabase } = await import('../src/db/driver.js');
    const db = createDatabase(join(fixture.data, 'mail.db'));
    try {
      const count = db.prepare('SELECT COUNT(*) AS count FROM pipeline_run_events WHERE run_id=? AND event_name=?')
        .get(runId, 'analysis_started').count;
      assert.equal(count, 0, 'empty window must not record analysis_started');
    } finally { db.close(); }
  } finally {
    cleanupFixture(fixture);
  }
});


test('a current workflow can reuse signed evidence after the legacy session lifetime', () => {
  const briefing = briefingFor({ run_id: 'daily-wf-2026-11-23-08166808-8879-4b28-9bc8-6ada5f6901a2' });
  const args = { run_id: briefing.run_id, report_date: REPORT_DATE, briefing, principal, signer };
  const opened = openEvidenceSession(args);
  const signed = signedReceipt(briefing);
  appendEvidenceReceipt({ ...args, evidence_session: opened.evidence_session_ref, signed_receipt: signed });
  const prior = new Date(Date.now() - 48 * 60 * 60 * 1000);
  utimesSync(sessionFile(briefing.run_id), prior, prior);
  assert.equal(openEvidenceSession(args).created, false);
  assert.deepEqual(listDailyEvidenceReceipts(args), [signed]);
});
