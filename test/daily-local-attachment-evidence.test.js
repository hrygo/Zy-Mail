import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { createRuntimeSigner } from '../src/knowledge/runtime.js';
import * as dailyEvidence from '../src/services/daily-evidence-read.js';
import { describeAttachmentText } from '../src/services/agent-attachment-read.js';
import { validateDailyEvidenceFreshness } from '../src/services/daily-analysis-submission.js';
import * as submission from '../src/services/daily-analysis-submission.js';
import { evidenceHash } from '../src/services/daily-source-context.js';
import { createDatabase } from '../src/db/driver.js';
import { initSchema } from '../src/db/index.js';
import { issueDailySourceContext } from '../src/services/daily-source-context.js';
import { buildDailyAnalysisPack } from '../src/services/daily-analysis-pack.js';
import { prepareDailyAnalysisContext } from '../src/services/daily-analysis-context.js';
import { loadDeclaredAnalysisContext } from '../src/services/pipeline-artifacts.js';
import { parseAttachmentTextArgs } from '../scripts/pipeline/attachment-text.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const signedXlsxTest = process.platform === 'win32' ? test.skip : test;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'daily-local-attachment-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'report.xlsx');
  writeFileSync(file, Buffer.from('PK\x03\x04fixture-workbook'));
  const row = { id: 1, email_id: 9, remote_id: 'remote-1', filename: 'report.xlsx',
    mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    size: 20, parsed_path: 'report.xlsx', message_id: 'm', api_mid: null };
  const db = { prepare: () => ({ get: () => row }) };
  const briefing = { pipeline: 'daily', run_id: 'run-original', cursor: { committed: true },
    emails: [{ message_id: 'm', mail_index: 9, text: 'body', attachments: [
      { attachment_id: 1, remote_id: 'remote-1', content_hash: null },
    ] }] };
  const signer = createRuntimeSigner({ keyPath: join(root, 'key'), allowKeyCreation: true });
  const principal = { principal_id: 'test' };
  const input = { attachment_id: 1, run_id: briefing.run_id, local_parse: true, offset: 1, max_chars: 2 };
  return { root, file, row, db, briefing, signer, principal, input };
}

signedXlsxTest('run-bound XLSX read signs the observed bytes and Unicode range without embedding text', async t => {
  const fx = fixture(t);
  const parse = async buffer => {
    assert.ok(Buffer.isBuffer(buffer), 'parser must receive an immutable byte snapshot');
    return { text: '甲😀乙丙', source_sha256: hash(buffer), parse_complete: true };
  };
  assert.equal(typeof dailyEvidence.readDailyEvidenceWithLocalParse, 'function');
  const result = await dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing }, parse });
  assert.equal(result.text, '😀乙');
  assert.ok(result.read_receipt);
  const signed = fx.signer.verify('daily-read-v1', result.read_receipt);
  assert.equal(signed.start, 1);
  assert.equal(signed.end, 3);
  assert.equal(signed.source_observation.kind, 'local_parse');
  assert.equal(signed.source_observation.scope, 'read_time_only');
  assert.equal(signed.source_observation.snapshot_file_hash_bound, false);
  assert.equal(signed.source_observation.raw_sha256, hash(readFileSync(fx.file)));
  assert.equal(signed.source_observation.remote_id, 'remote-1');
  assert.equal(JSON.stringify(signed).includes('😀乙'), false);
  assert.equal(fx.briefing.emails[0].attachments[0].content_hash, null);
});

signedXlsxTest('run-bound XLSX receipts require explicit complete parsing while allowing paged reads', async t => {
  const fx = fixture(t);
  for (const completeness of [{}, { parse_complete: false }]) {
    await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing },
      parse: async bytes => ({ text: '甲😀乙丙', source_sha256: hash(bytes), ...completeness }) }),
    error => error.code === 'SOURCE_NOT_AVAILABLE');
  }
  const result = await dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing },
    parse: async bytes => ({ text: '甲😀乙丙', source_sha256: hash(bytes), parse_complete: true }) });
  assert.equal(result.parse_complete, true);
  assert.equal(result.truncated, true, 'a bounded read may have another page despite complete extraction');
  assert.equal(result.next_offset, 3);
  assert.equal(result.text, '😀乙');
  assert.equal(fx.signer.verify('daily-read-v1', result.read_receipt).end, 3);
});

signedXlsxTest('run-bound local parse rejects an attachment reassigned since the briefing', async t => {
  const fx = fixture(t);
  fx.row.remote_id = 'different-remote';
  await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing },
    parse: async buffer => ({ text: '甲乙', source_sha256: hash(buffer), parse_complete: true }) }), { code: 'SOURCE_NOT_AVAILABLE' });
});

signedXlsxTest('run-bound local parse refuses a source changed during parsing', async t => {
  const fx = fixture(t);
  const parse = async buffer => {
    writeFileSync(fx.file, Buffer.from('PK\x03\x04changed-source'));
    return { text: '甲乙', source_sha256: hash(buffer), parse_complete: true };
  };
  await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing }, parse }));
});

signedXlsxTest('run-bound local parse rejects path escape and a symlink replacement', async t => {
  const fx = fixture(t);
  const outside = mkdtempSync(join(tmpdir(), 'daily-local-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const outsideFile = join(outside, 'report.xlsx');
  writeFileSync(outsideFile, readFileSync(fx.file));
  fx.row.parsed_path = outsideFile;
  const args = { ...fx, runContext: { briefing: fx.briefing },
    parse: async bytes => ({ text: '甲乙', source_sha256: hash(bytes), parse_complete: true }) };
  await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse(args));
  fx.row.parsed_path = 'report.xlsx';
  args.parse = async bytes => {
    fs.unlinkSync(fx.file);
    fs.symlinkSync(outsideFile, fx.file);
    return { text: '甲乙', source_sha256: hash(bytes), parse_complete: true };
  };
  await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse(args));
});

signedXlsxTest('run-bound local parse rejects a pre-existing final symlink even within the attachment root', async t => {
  const fx = fixture(t);
  const target = join(fx.root, 'replacement.xlsx');
  fs.renameSync(fx.file, target);
  fs.symlinkSync(target, fx.file);
  await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing },
    parse: async bytes => ({ text: '甲乙', source_sha256: hash(bytes), parse_complete: true }) }),
  error => error.code === 'SOURCE_NOT_AVAILABLE');
});

signedXlsxTest('run-bound local parse rejects a final symlink swap during parsing even with identical bytes', async t => {
  const fx = fixture(t);
  const target = join(fx.root, 'replacement.xlsx');
  writeFileSync(target, readFileSync(fx.file));
  await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing },
    parse: async bytes => {
      fs.unlinkSync(fx.file);
      fs.symlinkSync(target, fx.file);
      return { text: '甲乙', source_sha256: hash(bytes), parse_complete: true };
    } }), error => error.code === 'SOURCE_NOT_AVAILABLE');
});

test('the immutable snapshot does not follow a last-moment symlink swap', { skip: process.platform === 'win32' }, async t => {
  const fx = fixture(t);
  const target = join(fx.root, 'replacement.xlsx');
  writeFileSync(target, readFileSync(fx.file));
  const originalSpawn = childProcess.spawnSync;
  let switched = false;
  childProcess.spawnSync = (command, args, options) => {
    if (!switched && args?.[0]?.endsWith('/contained-attachment-file.js')) {
      fs.unlinkSync(fx.file);
      fs.symlinkSync(target, fx.file);
      switched = true;
    }
    return originalSpawn(command, args, options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing },
      parse: async bytes => ({ text: '甲乙', source_sha256: hash(bytes), parse_complete: true }) }));
    assert.equal(switched, true);
  } finally {
    childProcess.spawnSync = originalSpawn;
    syncBuiltinESMExports();
  }
});

signedXlsxTest('run-bound local parse enforces its limit before reading and detects file growth', async t => {
  const fx = fixture(t);
  const parse = async bytes => ({ text: '甲乙', source_sha256: hash(bytes), parse_complete: true });
  await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing },
    parse: async bytes => { fs.appendFileSync(fx.file, 'growth'); return parse(bytes); } }));
  // A sparse oversized fixture makes the pre-read byte limit observable without
  // allocating an oversized input buffer or storing a real document.
  fs.truncateSync(fx.file, 25 * 1024 * 1024 + 1);
  let parsed = false;
  await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing },
    parse: async bytes => { parsed = true; return parse(bytes); } }));
  assert.equal(parsed, false);
});

signedXlsxTest('attachment sniffing stops if a file grows past its byte budget', async t => {
  const fx = fixture(t);
  const originalRead = fs.readSync;
  const targetInode = fs.statSync(fx.file).ino;
  const limit = 32 * 1024 * 1024;
  let inspectedBytes = 0;
  fs.readSync = (fd, buffer, offset, length, position) => {
    if (fs.fstatSync(fd).ino === targetInode && typeof position === 'number' && length <= 64 * 1024) {
      if (position > limit + 64 * 1024) return 0;
      buffer.fill(0, offset, offset + length);
      if (position === 0) Buffer.from('PK\x03\x04').copy(buffer, offset);
      inspectedBytes += length;
      return length;
    }
    return originalRead(fd, buffer, offset, length, position);
  };
  syncBuiltinESMExports();
  try {
    const result = describeAttachmentText(fx.db, fx.input, { root: fx.root });
    assert.equal(result.text_state, 'failed');
    assert.equal(inspectedBytes, limit + 1);
  } finally {
    fs.readSync = originalRead;
    syncBuiltinESMExports();
  }
});

signedXlsxTest('local parse freshness verifies the current raw file and attachment identity', t => {
  const fx = fixture(t);
  const ref = { ref_id: 'attachment:1', source_kind: 'attachment', attachment_id: 1, message_id: 'm',
    source_observation: { kind: 'local_parse', scope: 'read_time_only', snapshot_file_hash_bound: false, email_id: 9,
      format: 'xlsx', remote_id: 'remote-1', raw_sha256: hash(readFileSync(fx.file)) },
    content_hash: evidenceHash('甲😀乙丙'), read_ranges: [{ start: 1, end: 3, text_hash: evidenceHash('😀乙') }] };
  const options = { db: fx.db, root: fx.root, evidence: { refs: [ref] }, refIds: ['attachment:1'] };
  assert.doesNotThrow(() => validateDailyEvidenceFreshness(options));
  for (const range of [
    { start: -1, end: 3, text_hash: evidenceHash('😀乙') },
    { start: 1, end: 20002, text_hash: evidenceHash('😀乙') },
    { start: 1, end: 3, text_hash: 'not-a-sha256' },
    { start: 1, end: 3, text: 'wrong text', text_hash: evidenceHash('😀乙') },
  ]) {
    assert.throws(() => validateDailyEvidenceFreshness({ ...options, evidence: { refs: [{ ...ref, read_ranges: [range] }] } }),
      error => error.code === 'SOURCE_FINGERPRINT_MISMATCH');
  }
  const target = join(fx.root, 'replacement.xlsx');
  fs.renameSync(fx.file, target);
  fs.symlinkSync(target, fx.file);
  assert.throws(() => validateDailyEvidenceFreshness(options), error => error.code === 'SOURCE_FINGERPRINT_MISMATCH');
  fs.unlinkSync(fx.file);
  fs.renameSync(target, fx.file);
  writeFileSync(fx.file, Buffer.from('PK\x03\x04changed-source'));
  assert.throws(() => validateDailyEvidenceFreshness(options), error => error.code === 'SOURCE_FINGERPRINT_MISMATCH');
});

test('the CLI accepts an explicit run-bound local parse request', () => {
  assert.equal(parseAttachmentTextArgs(['--id', '1', '--run-id', 'run-original', '--local-parse']).local_parse, true);
});

signedXlsxTest('submission reparses local evidence and rejects changed bytes or altered receipt hashes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'daily-local-submit-'));
  const dbPath = join(root, 'mail.db');
  const db = createDatabase(dbPath);
  initSchema(db);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const briefing = JSON.parse(readFileSync(new URL('./fixtures/contracts/briefing-v2.json', import.meta.url), 'utf8'));
  for (const email of briefing.emails) {
    email.api_mid = `api-${email.mail_index}`;
    db.prepare('INSERT INTO emails (id,message_id,api_mid,subject,date,text_body,direction) VALUES (?,?,?,?,?,?,?)')
      .run(email.mail_index, email.message_id, email.api_mid, email.subject, email.date, email.text, 'inbound');
  }
  const attachmentPath = join(root, 'report.xlsx');
  writeFileSync(attachmentPath, Buffer.from('PK\x03\x04fixture-workbook'));
  const email = briefing.emails[0];
  db.prepare('INSERT INTO attachments (id,email_id,remote_id,filename,mime_type,size,parsed_path) VALUES (1,?,?,?,?,?,?)')
    .run(email.mail_index, 'remote-1', 'report.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 20, 'report.xlsx');
  email.attachments = [{ attachment_id: 1, remote_id: 'remote-1', content_hash: null }];
  const principal = { principal_id: 'test', scopes: ['personal'], capabilities: ['knowledge_read', 'knowledge_write'], clearance: 'restricted' };
  const signer = createRuntimeSigner({ keyPath: join(root, 'key'), allowKeyCreation: true });
  let parseCalls = 0;
  const parse = async bytes => { parseCalls += 1; return { text: '甲😀乙丙', source_sha256: hash(bytes), parse_complete: true }; };
  const runContext = { briefing, accountNamespace: 'test' };
  const observed = await dailyEvidence.readDailyEvidenceWithLocalParse({ db, input: {
    attachment_id: 1, run_id: briefing.run_id, local_parse: true, offset: 1, max_chars: 2,
  }, principal, signer, runContext, root, parse });
  // d955 issued exactly this signed observation without the later explicit
  // snapshot_file_hash_bound flag; the rest of the receipt remains unchanged.
  const legacy = signer.verify('daily-read-v1', observed.read_receipt);
  delete legacy.source_observation.snapshot_file_hash_bound;
  const legacySigned = signer.sign('daily-read-v1', legacy);
  const secondPage = await dailyEvidence.readDailyEvidenceWithLocalParse({ db, input: {
    attachment_id: 1, run_id: briefing.run_id, local_parse: true, offset: 3, max_chars: 1,
  }, principal, signer, runContext, root, parse });
  const context = await prepareDailyAnalysisContext({ briefing, principal, signer,
    local: { tasks: () => ({ items: [], complete: true }), knowledge: () => ({ items: [], complete: true }) } });
  const source = issueDailySourceContext({ briefing, accountNamespace: 'test', signer,
    loadEmail: mid => db.prepare('SELECT * FROM emails WHERE api_mid=?').get(mid) });
  const pack = buildDailyAnalysisPack(briefing, { evidence: source });
  const analysis = { schema_version: 2, pipeline: 'daily', run_id: briefing.run_id,
    counts: { total: 2, p0: 1, p1: 1, p2: 0 }, context_fingerprint: context.fingerprint, summary: '测试',
    messages: briefing.emails.map(e => ({ ...e, facts: ['事实'], interpretation: '解释', action_state: 'none',
      knowledge_assessment: { decision: 'not_reusable', reason: '一次性' } })),
    actions: [], connections: [], knowledge_proposals: [{ proposal_id: 'proposal_attachment',
      claim: '需要持续参考材料', type: 'formal_rule', scope: 'personal', evidence_refs: ['attachment:1'],
      validity: { expected_valid_days: null, valid_until: null, review_after: null, basis_refs: ['attachment:1'], basis: '材料要求' },
      reuse_reason: '供后续核对' }] };
  const args = { db, analysis, runContext, principal, signer, context, pages: context.pages, pack, root, parse,
    analysisPath: join(root, 'analysis.json'), evidencePath: join(root, 'evidence.json'), read_receipts: [legacySigned, secondPage.read_receipt] };
  assert.equal(typeof submission.submitDailyAnalysisWithLocalParse, 'function');
  parseCalls = 0;
  const accepted = await submission.submitDailyAnalysisWithLocalParse(args);
  assert.equal(parseCalls, 1, 'multiple pages of the same bytes share one reparse');
  assert.deepEqual(accepted.knowledge_screening[0].reasons, ['attachment_not_materialized']);
  assert.equal(accepted.knowledge_screening[0].eligible, false);
  assert.deepEqual(accepted.capture_contexts, []);
  const saved = readFileSync(args.evidencePath, 'utf8');
  const evidence = JSON.parse(saved);
  const ref = evidence.refs.find(item => item.attachment_id === 1);
  assert.equal(ref.source_observation.scope, 'read_time_only');
  assert.equal(ref.source_observation.snapshot_file_hash_bound, false);
  assert.deepEqual(ref.read_ranges, [
    { start: 1, end: 3, text_hash: evidenceHash('😀乙') },
    { start: 3, end: 4, text_hash: evidenceHash('丙') },
  ]);
  assert.equal(saved.includes('甲😀乙丙'), false);
  assert.equal(saved.includes('😀乙'), false);
  assert.equal(saved.includes('丙'), false);
  const runtimePaths = { db: dbPath, attachments: root, analysisEvidence: args.evidencePath,
    analysisContext: join(root, 'context.json'), analysisContextPages: join(root, 'pages.json') };
  writeFileSync(runtimePaths.analysisContext, JSON.stringify(context));
  writeFileSync(runtimePaths.analysisContextPages, JSON.stringify(context.pages));
  const loadArgs = { paths: runtimePaths, runId: briefing.run_id, analysis, briefing, principal, signer };
  assert.doesNotThrow(() => loadDeclaredAnalysisContext({ ...loadArgs, verifyLocalSources: true }));
  for (const mutate of [
    range => { range.text_hash = evidenceHash('伪造'); },
    range => { range.start = 0; },
  ]) {
    const altered = structuredClone(evidence);
    mutate(altered.refs.find(item => item.attachment_id === 1).read_ranges[0]);
    writeFileSync(args.evidencePath, JSON.stringify(altered));
    assert.throws(() => loadDeclaredAnalysisContext({ ...loadArgs, verifyLocalSources: true }),
      error => error.code === 'SOURCE_NOT_AVAILABLE');
  }
  writeFileSync(args.evidencePath, saved);
  // Historical sealed evidence may contain excerpts; keep validating it in
  // place instead of rewriting an existing, signed historical artifact.
  const historical = structuredClone(evidence);
  const historicalRanges = historical.refs.find(item => item.attachment_id === 1).read_ranges;
  historicalRanges[0].text = '😀乙';
  historicalRanges[1].text = '丙';
  delete historical.seal;
  historical.seal = signer.sign('daily-submission-v1', { run_id: briefing.run_id,
    run_fingerprint: historical.run_fingerprint, analysis_hash: evidenceHash(analysis),
    context_fingerprint: context.fingerprint, evidence_hash: evidenceHash(historical) });
  const historicalPath = join(root, 'historical-evidence.json');
  writeFileSync(historicalPath, JSON.stringify(historical));
  const historicalArgs = { ...loadArgs, paths: { ...runtimePaths, analysisEvidence: historicalPath } };
  assert.doesNotThrow(() => loadDeclaredAnalysisContext({ ...historicalArgs, verifyLocalSources: true }));
  const decoded = signer.verify('daily-read-v1', observed.read_receipt);
  const forged = signer.sign('daily-read-v1', { ...decoded, text_hash: evidenceHash('伪造') });
  await assert.rejects(() => submission.submitDailyAnalysisWithLocalParse({ ...args, read_receipts: [forged] }),
    error => error.code === 'SOURCE_NOT_AVAILABLE');
  for (const mutate of [
    observation => { delete observation.scope; },
    observation => { delete observation.raw_sha256; },
    observation => { observation.unexpected = 'extra'; },
    observation => { observation.snapshot_file_hash_bound = true; },
    observation => { observation.raw_sha256 = '0'.repeat(64); },
    observation => { observation.remote_id = 'other'; },
  ]) {
    const altered = structuredClone(legacy);
    mutate(altered.source_observation);
    const signed = signer.sign('daily-read-v1', altered);
    await assert.rejects(() => submission.submitDailyAnalysisWithLocalParse({ ...args, read_receipts: [signed] }),
      error => error.code === 'SOURCE_NOT_AVAILABLE');
  }
  const extraTopLevel = signer.sign('daily-read-v1', { ...legacy, unexpected: 'extra' });
  await assert.rejects(() => submission.submitDailyAnalysisWithLocalParse({ ...args, read_receipts: [extraTopLevel] }),
    error => error.code === 'SOURCE_NOT_AVAILABLE');
  writeFileSync(attachmentPath, Buffer.from('PK\x03\x04changed-source'));
  await assert.rejects(() => submission.submitDailyAnalysisWithLocalParse(args),
    error => error.code === 'SOURCE_NOT_AVAILABLE');
  assert.throws(() => loadDeclaredAnalysisContext({ ...loadArgs, verifyLocalSources: true }),
    error => error.code === 'SOURCE_FINGERPRINT_MISMATCH');
  assert.doesNotThrow(() => loadDeclaredAnalysisContext(loadArgs));
  fs.unlinkSync(attachmentPath);
  assert.doesNotThrow(() => loadDeclaredAnalysisContext(historicalArgs));
  db.prepare("INSERT INTO pipeline_runs(run_id,pipeline,start_index,end_index,input_count,status,created_at,briefing_path) VALUES (?,'daily',10,12,2,'completed',?,?)")
    .run(briefing.run_id, new Date().toISOString(), join(root, 'briefing.json'));
  const savedAnalysis = readFileSync(args.analysisPath, 'utf8');
  parseCalls = 0;
  const replay = await submission.submitDailyAnalysisWithLocalParse(args);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.capture_contexts, []);
  assert.equal(parseCalls, 0, 'completed replay must not parse or require the deleted attachment');
  await assert.rejects(() => submission.submitDailyAnalysisWithLocalParse({ ...args,
    analysis: { ...analysis, summary: '已完成后改写' } }), error => error.code === 'REVISION_CONFLICT');
  await assert.rejects(() => submission.submitDailyAnalysisWithLocalParse({ ...args,
    principal: { ...principal, capabilities: ['knowledge_read'] } }), error => error.code === 'CAPABILITY_DENIED');
  await assert.rejects(() => submission.submitDailyAnalysisWithLocalParse({ ...args,
    context: { ...context, fingerprint: 'sha256:' + '0'.repeat(64) } }), error => error.code === 'SOURCE_NOT_AVAILABLE');
  assert.equal(readFileSync(args.analysisPath, 'utf8'), savedAnalysis);
  assert.equal(readFileSync(args.evidencePath, 'utf8'), saved);
});

signedXlsxTest('isolated CLI reads a real XLSX, submits its receipt and refuses changed input before artifact build', t => {
  const home = mkdtempSync(join(tmpdir(), 'daily-xlsx-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const attachmentRoot = join(home, 'data', 'attachments');
  fs.mkdirSync(attachmentRoot, { recursive: true });
  const entries = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>隔离证据😀</t></is></c></row></sheetData></worksheet>',
  };
  const workbook = Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, xml]) => [name, Buffer.from(xml)]))));
  const attachmentPath = join(attachmentRoot, 'report.xlsx');
  writeFileSync(attachmentPath, workbook);
  const env = { ...process.env, HOME: home, ZYMAIL_HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') };
  const seed = `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { createDatabase } from './src/db/driver.js';
    import { initSchema } from './src/db/index.js';
    import { paths } from './src/paths.js';
    import { createRuntimeSigner } from './src/knowledge/runtime.js';
    import { createLocalCliPrincipal } from './src/knowledge/policy.js';
    import { issueDailySourceContext } from './src/services/daily-source-context.js';
    import { buildDailyAnalysisPack } from './src/services/daily-analysis-pack.js';
    import { prepareDailyAnalysisContext } from './src/services/daily-analysis-context.js';
    const db = createDatabase(paths.db); initSchema(db);
    const briefing = JSON.parse(readFileSync('./test/fixtures/contracts/briefing-v2.json', 'utf8'));
    briefing.analysis_contract = 'agent-analysis-v2';
    for (const e of briefing.emails) db.prepare('INSERT INTO emails (id,message_id,subject,date,text_body,direction) VALUES (?,?,?,?,?,?)')
      .run(e.mail_index,e.message_id,e.subject,e.date,e.text,'inbound');
    const email = briefing.emails[0];
    db.prepare('INSERT INTO attachments (id,email_id,remote_id,filename,mime_type,size,parsed_path) VALUES (1,?,?,?,?,?,?)')
      .run(email.mail_index,'remote-1','report.xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',${workbook.length},'report.xlsx');
    email.attachments=[{attachment_id:1,remote_id:'remote-1',filename:'report.xlsx',content_hash:null}];
    db.prepare("INSERT INTO pipeline_runs(run_id,pipeline,start_index,end_index,input_count,status,created_at,briefing_path) VALUES (?,'daily',10,12,2,'ready',?,?)")
      .run(briefing.run_id,new Date().toISOString(),paths.agentBrief);
    const principal=createLocalCliPrincipal(),signer=createRuntimeSigner({allowKeyCreation:true});
    const context=await prepareDailyAnalysisContext({briefing,principal,signer,local:{tasks:()=>({items:[],complete:true}),knowledge:()=>({items:[],complete:true})}});
    const source=issueDailySourceContext({briefing,accountNamespace:'',signer});
    const pack=buildDailyAnalysisPack(briefing,{evidence:source});
    const analysis={schema_version:2,pipeline:'daily',run_id:briefing.run_id,counts:{total:2,p0:1,p1:1,p2:0},context_fingerprint:context.fingerprint,
      summary:'隔离日报',messages:briefing.emails.map(e=>({...e,facts:['事实'],interpretation:'解释',action_state:'none',knowledge_assessment:{decision:'not_reusable',reason:'一次性'}})),
      actions:[],connections:[],knowledge_proposals:[]};
    for(const [path,value] of [[paths.agentBrief,briefing],[paths.analysisInput,pack],[paths.analysisContext,context],[paths.analysisContextPages,context.pages]])
      writeFileSync(path,JSON.stringify(value));
    db.close(); process.stdout.write(JSON.stringify({run_id:briefing.run_id,analysis}));
  `;
  const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', seed], { cwd: process.cwd(), env, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const { run_id, analysis } = JSON.parse(seeded.stdout);
  const cli = (...args) => spawnSync(process.execPath, [join(process.cwd(), 'bin', 'zy-mail.js'), ...args, '--agent-json'],
    { cwd: process.cwd(), env, encoding: 'utf8', timeout: 60000 });
  const read = cli('attachment', 'text', '--id', '1', '--run-id', run_id, '--local-parse');
  assert.equal(read.status, 0, read.stderr);
  const receipt = JSON.parse(read.stdout);
  assert.equal(receipt.status, 'ready');
  assert.match(receipt.data.text, /隔离证据😀/);
  assert.equal(receipt.data.source_observation.snapshot_file_hash_bound, false);
  assert.equal(receipt.side_effects.local_write, false);
  const request = join(home, 'request.json');
  writeFileSync(request, JSON.stringify({ run_id, analysis, read_receipts: [receipt.data.read_receipt] }));
  const submit = cli('pipeline', 'analysis-submit', '--input', request);
  assert.equal(submit.status, 0, submit.stderr);
  assert.equal(JSON.parse(submit.stdout).code, 'PIPELINE_ANALYSIS_ACCEPTED');
  const evidence = JSON.parse(readFileSync(join(home, 'data', 'agent-analysis-evidence.json'), 'utf8'));
  assert.equal(evidence.refs.find(ref => ref.attachment_id === 1).source_observation.raw_sha256, hash(workbook));
  const build = () => spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'pipeline', 'build-artifacts.js')],
    { cwd: process.cwd(), env, encoding: 'utf8', timeout: 60000 });
  const firstBuild = build();
  assert.equal(firstBuild.status, 0, firstBuild.stderr);
  fs.appendFileSync(attachmentPath, 'tampered');
  const rejectedBuild = build();
  assert.notEqual(rejectedBuild.status, 0);
  const rejectedDeploy = cli('deploy');
  assert.notEqual(rejectedDeploy.status, 0);
  const deployResult = JSON.parse(rejectedDeploy.stdout);
  assert.notEqual(deployResult.status, 'ready');
  assert.match(deployResult.message, /no longer matches the captured fingerprint/i);
});

test('Windows fails closed when a run-bound XLSX snapshot cannot be opened without following links', { skip: process.platform !== 'win32' }, async t => {
  const fx = fixture(t);
  await assert.rejects(() => dailyEvidence.readDailyEvidenceWithLocalParse({ ...fx, runContext: { briefing: fx.briefing },
    parse: async bytes => ({ text: '甲乙', source_sha256: hash(bytes), parse_complete: true }) }),
  error => error.code === 'ATTACHMENT_LOCAL_PARSE_UNSUPPORTED');
});
