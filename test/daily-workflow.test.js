import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { zipSync } from 'fflate';

const testRoot = mkdtempSync(join(tmpdir(), 'daily-workflow-test-'));
Object.assign(process.env, { HOME: testRoot, ZYMAIL_HOME: testRoot, XDG_DATA_HOME: testRoot });
after(() => rmSync(testRoot, { recursive: true, force: true }));
const { cleanupFixture, createCliFixture, insertInbound } = await import('./helpers/cli-fixtures.js');
const { buildMarkdownArtifact } = await import('../src/artifacts/builders.js');
const { contentDigest } = await import('../src/cli/agent-result.js');
const { createOperationService } = await import('../src/knowledge/operations.js');
const { planDailyAnalysisShards } = await import('../src/services/daily-analysis-shards.js');
const { backfillDailyReportsIfEmpty } = await import('../src/services/daily-report-store.js');
const { dailyWorkflowRunPaths, reserveDailyWorkflowSlot, saveDailyWorkflowSlot } = await import('../src/services/daily-workflow-state.js');
const { beginPipelineRun, commitPipelineRun } = await import('../src/services/pipeline-cursor.js');
const { buildDailyBriefing, loadLocalInboundEmails } = await import('../src/services/local-briefing.js');
const { buildDailyAnalysisPack } = await import('../src/services/daily-analysis-pack.js');

const cli = resolve(import.meta.dirname, '../bin/zy-mail.js');
const service = new URL('../src/services/daily-workflow.js', import.meta.url).href;

function fixture(t, count = 0, text = '来信正文🧾'.repeat(550)) {
  const fx = createCliFixture();
  t.after(() => cleanupFixture(fx));
  const home = join(fx.home, 'test-home');
  mkdirSync(home);
  if (count > 0) fx.db.transaction(() => {
    const classify = fx.db.prepare("INSERT INTO classifications (email_id,level,classified_by) VALUES (?,'P1','rule')");
    for (let i = 0; i < count; i += 1) {
      const id = insertInbound(fx.db, {
        subject: `合成邮件 ${i + 1}`, text_body: text, date: '2026-08-27T08:00:00+08:00',
      });
      classify.run(id);
    }
  })();
  function call(input, expected = 0, command = 'daily-workflow', args = ['--input', '-'], extraEnv = {}) {
    const result = spawnSync(process.execPath, [cli, command, ...args, '--agent-json'], {
      env: { ...process.env, HOME: home, ZYMAIL_HOME: fx.home, XDG_DATA_HOME: home,
        NODE_ENV: 'test', ...extraEnv },
      encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input), timeout: 15_000,
    });
    const response = JSON.parse(result.stdout);
    assert.equal(result.status, expected, `${JSON.stringify(response)}\n${result.stderr}`);
    assert.equal(response.command, command);
    assert.equal(response.product, 'zy-mail');
    assert.equal(response.side_effects.remote_read, false);
    assert.equal(response.side_effects.remote_write, false);
    return { response, bytes: Buffer.byteLength(result.stdout) };
  }
  function onDate(input, now, expectedCode) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { runDailyWorkflow } from ${JSON.stringify(service)};
      const input = JSON.parse((await import('node:fs')).readFileSync(0, 'utf8'));
      const options = { now: new Date(${JSON.stringify(now)}), measure: data => Buffer.byteLength(JSON.stringify(data)) };
      const run = request => runDailyWorkflow(request, options);
      try {
        if (Array.isArray(input)) {
          const results = [];
          for (const request of input) results.push(await run(request));
          console.log(JSON.stringify(results));
        } else console.log(JSON.stringify(await run(input)));
      } catch (error) {
        if (!${JSON.stringify(Boolean(expectedCode))}) throw error;
        console.log(JSON.stringify({ code: error.code, data: error.details }));
      }
    `], { env: { ...process.env, HOME: home, ZYMAIL_HOME: fx.home, XDG_DATA_HOME: home, NODE_ENV: 'test' },
      input: JSON.stringify(input), encoding: 'utf8', timeout: Array.isArray(input) ? 60_000 : 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.signal);
    const data = JSON.parse(result.stdout);
    if (expectedCode) assert.equal(data.code, expectedCode, result.stdout);
    return data;
  }
  return { ...fx, call, onDate, text };
}

function reserveOldWindow(fx) {
  const { report_date } = fx.call({ action: 'status' }).response.data;
  const { run_id } = reserveDailyWorkflowSlot(report_date, '', { data: fx.data });
  beginPipelineRun(fx.db, 'daily', { runId: run_id });
  return run_id;
}

test('an empty day closes after one begin and a repeat retains the original run and window', (t) => {
  const fx = fixture(t);
  const status = fx.call({ action: 'status' }).response;
  assert.equal(status.data.state, 'not_started');
  assert.equal(status.side_effects.local_write, false);
  const first = fx.call({ action: 'begin' }).response;
  assert.equal(first.data.state, 'empty');
  assert.equal(first.data.next_action, null);
  insertInbound(fx.db);
  const second = fx.call({ action: 'begin' }).response;
  assert.equal(second.data.run_id, first.data.run_id);
  assert.equal(second.data.counts.total, 0);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline=?').get('daily').count, 1);
});

test('a request written to stdin in separate chunks produces one complete receipt', async (t) => {
  const fx = fixture(t);
  const child = spawn(process.execPath, [cli, 'daily-workflow', '--input', '-', '--agent-json'], {
    env: { ...process.env, ZYMAIL_HOME: fx.home, NODE_ENV: 'test' },
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 10_000,
  });
  t.after(() => child.kill());
  const closed = once(child, 'close');
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  // A broken reader can close the pipe before the writer sends the rest of the request.
  child.stdin.on('error', () => {});
  child.stdin.write('{"action":');
  await delay(750);
  child.stdin.end('"status"}');
  const [code] = await closed;
  const receipt = JSON.parse(stdout);
  assert.equal(code, 0, stdout);
  assert.equal(receipt.data.state, 'not_started');
});

const semanticFor = mails => ({ summary: '合成报告', messages: mails.map(mail => ({
  mail_index: mail.mail_index, facts: ['合成任务材料'], interpretation: '供对照验收',
  action_state: 'none', knowledge_assessment: { decision: 'not_reusable', reason: '仅为验收' },
})), actions: [], connections: [], knowledge_proposals: [] });

test('two extraneous shard submissions leave the same 25-mail run available for correction', (t) => {
  const fx = fixture(t, 25, '简短的合成邮件');
  let page = fx.call({ action: 'begin', max_bytes: 5000 }).response.data;
  const { run_id, cursor } = page;
  const mails = [...page.mails];
  assert.equal(page.next_action.action, 'read');
  assert.equal(page.analysis_template, undefined);
  while (page.next_action.action === 'read') {
    page = fx.call({ action: 'read', ...page.next_action.args }).response.data;
    mails.push(...page.mails);
  }
  const analysis = semanticFor(mails);
  const incorrect = shard_index => ({ action: 'submit', run_id, analysis: {
    ...analysis, shards: [{ shard_index, summary: '误填的分组摘要' }],
  } });
  const rejected = fx.call(incorrect(0), 1).response;
  assert.deepEqual(fx.call(incorrect(0), 1).response, rejected);
  const rejectedAgain = fx.call(incorrect(1), 1).response;
  const status = fx.call({ action: 'status', run_id }).response.data;
  assert.equal(status.state, 'needs_analysis');
  assert.equal(mails.length, 25);
  assert.equal(page.analysis_plan.state, 'single');
  assert.equal(page.analysis_plan.required_shards, 1);
  assert.equal(page.analysis_plan.required_shard_summaries, 0);
  assert.deepEqual(page.analysis_template, { summary: '', messages: [], connections: [], actions: [], knowledge_proposals: [] });
  assert.equal(rejected.code, 'INVALID_ARGUMENT');
  assert.match(rejected.message, /删除多填的 1 条分组摘要/);
  const issue = {
    path: '/analysis/shards', reason: 'ORDERED_SHARDS_REQUIRED', rule: 'UNEXPECTED_SHARD_SUMMARIES',
    expected_count: 0, actual_count: 1,
  };
  assert.deepEqual(rejected.data.validation_issues, [issue]);
  assert.deepEqual(rejected.data.repair, { op: 'remove', path: '/analysis/shards' });
  assert.equal(rejected.data.failure_stage, 'validate');
  assert.equal(rejected.data.business_write_started, false);
  assert.equal(rejected.data.retryable_repair, true);
  assert.deepEqual(rejected.data.next_action, { action: 'submit', args: { run_id } });
  assert.deepEqual(rejectedAgain.data.validation_issues, [issue]);
  assert.equal(rejectedAgain.data.retryable_repair, false);
  assert.equal(rejectedAgain.data.next_action, null);
  assert.equal(fx.call(incorrect(0), 1).response.data.retryable_repair, false);
  assert.deepEqual(status.last_validation_issue, issue);
  assert.deepEqual(status.next_action, { action: 'begin', args: { run_id } });
  assert.equal(existsSync(dailyWorkflowRunPaths(run_id, { data: fx.data }).agentAnalysis), false);
  const resumed = fx.call({ action: 'begin', run_id, max_bytes: 65536 }).response.data;
  assert.deepEqual(resumed.cursor, cursor);
  assert.deepEqual(resumed.mails.map(mail => mail.mail_index), mails.map(mail => mail.mail_index));
  const submit = { action: 'submit', run_id, analysis: { ...resumed.analysis_template, ...analysis } };
  const sealed = fx.call(submit).response.data;
  assert.equal(sealed.run_id, run_id);
  assert.deepEqual(sealed.cursor, cursor);
  assert.deepEqual(sealed.verification, { scope: 'report', ok: true });
  assert.equal(sealed.report.counts.total, 25);
  assert.equal(fx.call(submit).response.data.report_hash, sealed.report_hash);
  assert.equal(fx.call({ ...submit, analysis: { ...submit.analysis, summary: '改写报告' } }, 1).response.code,
    'IDEMPOTENCY_CONFLICT');
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 1);
});

test('schema and ordered mail failures identify the field before any report is written', t => {
  const fx = fixture(t, 2, '合成正文');
  const { run_id, report_date, mails } = fx.call({ action: 'begin' }).response.data;
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${report_date}.json`);
  const before = readFileSync(slotPath, 'utf8');
  const analysis = semanticFor(mails);
  const submit = fields => fx.call({ action: 'submit', run_id, analysis: { ...analysis, ...fields } }, 1).response;
  const schema = submit({ shards: Array.from({ length: 9 }, (_, shard_index) => ({ shard_index, summary: '不应回显的正文' })) });
  assert.equal(schema.code, 'INVALID_ARGUMENT');
  assert.equal(schema.data.failure_stage, 'input');
  assert.equal(schema.data.next_action, undefined);
  assert.equal(schema.data.retryable_repair, undefined);
  assert.deepEqual(schema.data.validation_issues, [
    { path: '/analysis/shards', rule: 'maxItems', limit: 8 },
    { path: '/analysis/shards/8/shard_index', rule: 'maximum', limit: 7 },
  ]);
  assert.equal(schema.side_effects.local_read, false);
  assert.equal(schema.side_effects.local_write, false);
  assert.equal(readFileSync(slotPath, 'utf8'), before);
  assert.doesNotMatch(JSON.stringify(schema), /不应回显的正文/);
  const missingAnalysis = fx.call({ action: 'submit', run_id }, 1).response.data;
  assert.equal(missingAnalysis.failure_stage, 'input');
  assert.deepEqual(missingAnalysis.validation_issues, [{ path: '/analysis', rule: 'required' }]);
  const { knowledge_assessment: _assessment, ...incompleteMessage } = analysis.messages[0];
  const missingAssessment = submit({ messages: [incompleteMessage, analysis.messages[1]] }).data;
  assert.deepEqual(missingAssessment.validation_issues, [{ path: '/analysis/messages/0/knowledge_assessment', rule: 'required' }]);
  assert.equal(fx.call({ action: 'status', run_id, analysis: {} }, 1).response.data.failure_stage, undefined);
  const missing = submit({ messages: analysis.messages.slice(0, 1) });
  const prefix = { path: '/analysis/messages', reason: 'ORDERED_COVERAGE_REQUIRED', expected_count: 2 };
  assert.deepEqual(missing.data.validation_issues, [{
    ...prefix, actual_count: 1, message_offset: 1, expected_mail_index: mails[1].mail_index, actual_mail_index: null,
  }]);
  assert.equal(missing.data.retryable_repair, true);
  const reordered = submit({ messages: [...analysis.messages].reverse() });
  assert.deepEqual(reordered.data.validation_issues, [{
    ...prefix, actual_count: 2, message_offset: 0, expected_mail_index: mails[0].mail_index, actual_mail_index: mails[1].mail_index,
  }]);
  assert.equal(reordered.data.retryable_repair, false);
  assert.equal(fx.call({ action: 'submit', run_id, analysis: { ...analysis, shards: [] } }).response.data.verification.ok, true);
});

test('a tight final handoff page can be retried at the same position with the template', t => {
  const fx = fixture(t, 2, '合成正文🧾');
  const { run_id } = fx.call({ action: 'begin' }).response.data;
  const read = { action: 'read', run_id, section: 'handoff', page_start: 1, max_bytes: 2048 };
  const { bytes, response: { data: full } } = fx.call(read);
  assert.ok(full.analysis_template);
  assert.equal(full.next_start, null);
  const tooSmall = fx.call({ ...read, max_bytes: bytes - 10 }, 1).response;
  assert.equal(tooSmall.code, 'OUTPUT_BUDGET_TOO_SMALL');
  assert.equal(tooSmall.data.next_action.args.page_start, 1);
  const { action, args } = tooSmall.data.next_action;
  const retried = fx.call({ action, ...args });
  assert.ok(retried.bytes <= args.max_bytes);
  assert.deepEqual(retried.response.data.mails, full.mails);
  assert.deepEqual(retried.response.data.analysis_template, full.analysis_template);
});

function saveLegacyInputRejection(fx, { run_id, report_date }, issue) {
  const file = join(fx.data, 'daily-workflow', 'dates', `${report_date}.json`);
  const slot = JSON.parse(readFileSync(file, 'utf8'));
  const data = { failure_stage: 'validate', business_write_started: false, retryable_repair: false,
    validation_issues: [issue], next_action: null };
  const last_rejection = { hash: contentDigest({ run_id, issue }), data };
  saveDailyWorkflowSlot({ ...slot, state: 'blocked', reason_code: 'ANALYSIS_INPUT_REJECTED',
    validation_attempts: 2, last_rejection }, { data: fx.data });
  return file;
}

test('a legacy blocked report is discoverable and reopens only by its original run on the next date', t => {
  const fx = fixture(t, 25, '合成短邮件');
  const original = fx.onDate({ action: 'begin' }, '2026-08-27T23:55:00+08:00');
  const nextDay = '2026-08-28T00:01:00+08:00';
  const { run_id, report_date, cursor } = original;
  const issue = { path: '/analysis/shards', reason: 'ORDERED_SHARDS_REQUIRED' };
  const file = saveLegacyInputRejection(fx, original, issue);
  const before = readFileSync(file, 'utf8');
  const action = { action: 'begin', args: { run_id } };
  const status = fx.onDate({ action: 'status', run_id }, nextDay);
  assert.equal(status.state, 'blocked');
  assert.equal(status.next_action, null);
  assert.deepEqual(status.last_validation_issue, issue);
  assert.deepEqual(status.recovery.next_action, action);
  const backlog = fx.onDate({ action: 'status' }, nextDay).unfinished_reports;
  assert.deepEqual(backlog.map(({ run_id, next_action }) => ({ run_id, next_action })), [{ run_id, next_action: null }]);
  assert.deepEqual(backlog[0].recovery.next_action, action);
  assert.equal(readFileSync(file, 'utf8'), before);
  insertInbound(fx.db, { subject: '当天的新邮件' });
  const current = fx.onDate({ action: 'begin' }, nextDay);
  assert.equal(current.cursor.start_exclusive, cursor.end_inclusive);
  assert.equal(readFileSync(file, 'utf8'), before);
  const getCursor = () => ({ ...fx.db.prepare("SELECT committed_index, last_run_id FROM pipeline_cursors WHERE pipeline='daily'").get() });
  assert.deepEqual(getCursor(), { committed_index: current.cursor.end_inclusive, last_run_id: current.run_id });
  const reopened = fx.onDate({ action: action.action, ...action.args }, nextDay);
  assert.equal(reopened.state, 'needs_analysis');
  assert.deepEqual(reopened.cursor, cursor);
  assert.deepEqual(reopened.mails, original.mails);
  assert.deepEqual(fx.onDate({ action: 'begin', run_id }, nextDay), reopened);
  const slot = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(slot.validation_recovery, { reason_code: 'ANALYSIS_INPUT_REJECTED', validation_attempts: 2, validation_issue: issue });
  assert.equal(slot.last_rejection, undefined);
  assert.equal(slot.validation_attempts, undefined);
  const analysis = semanticFor(reopened.mails);
  const report = fx.onDate({ action: 'submit', run_id, analysis }, nextDay);
  assert.deepEqual(report.verification, { scope: 'report', ok: true });
  assert.deepEqual(report.allowed_delivery, []);
  assert.equal(report.report.report_date, report_date);
  assert.equal(report.report.counts.total, 25);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS n FROM workspace_operations WHERE kind='delivery'").get().n, 0);
  assert.deepEqual(getCursor(), { committed_index: current.cursor.end_inclusive, last_run_id: current.run_id });
});

test('legacy rejection recovery requires the original account, verified snapshot and no prior business effect', t => {
  const fx = fixture(t, 2, '合成短邮件');
  const original = fx.call({ action: 'begin' }).response.data;
  const { run_id } = original;
  const issue = { path: '/analysis/messages', reason: 'ORDERED_COVERAGE_REQUIRED' };
  const file = saveLegacyInputRejection(fx, original, issue);
  const initial = readFileSync(file, 'utf8');
  const { agentBrief, agentAnalysis } = dailyWorkflowRunPaths(run_id, { data: fx.data });
  const begin = { action: 'begin', run_id };
  const blocked = reason => {
    const before = readFileSync(file, 'utf8');
    const response = fx.call(begin, 1).response;
    assert.equal(response.code, 'DAILY_VALIDATION_RECOVERY_BLOCKED');
    assert.equal(response.data.reason_code, reason);
    assert.equal(readFileSync(file, 'utf8'), before);
  };
  const invalidProof = JSON.parse(initial);
  invalidProof.last_rejection.data.business_write_started = true;
  writeFileSync(file, JSON.stringify(invalidProof));
  blocked('VALIDATION_RECOVERY_PROOF_UNAVAILABLE');
  writeFileSync(file, initial);
  const config = join(fx.home, 'config.toml');
  writeFileSync(config, '[user]\nemail = "another-fixture@example.test"\n');
  assert.equal(fx.call(begin, 1).response.code, 'DAILY_WORKFLOW_ACCOUNT_CHANGED');
  assert.equal(readFileSync(file, 'utf8'), initial);
  rmSync(config);
  const briefing = readFileSync(agentBrief);
  rmSync(agentBrief);
  const missing = fx.call(begin, 1).response;
  assert.equal(missing.code, 'DAILY_SNAPSHOT_MISMATCH');
  assert.equal(readFileSync(file, 'utf8'), initial);
  writeFileSync(agentBrief, briefing);
  writeFileSync(agentAnalysis, '{}');
  blocked('VALIDATION_RECOVERY_ARTIFACT_EXISTS');
  rmSync(agentAnalysis);
  const ledger = createOperationService({ db: fx.db });
  const op = ledger.begin({ scope_id: 'local', principal_id: 'local_user', kind: 'delivery',
    action: 'daily-workflow:plan', target_id: run_id, request_key: run_id, request: { run_id } }).operation;
  blocked('VALIDATION_RECOVERY_DELIVERY_EXISTS');
  fx.db.prepare('DELETE FROM workspace_operations WHERE operation_id=?').run(op.operation_id);
  const oldComponent = ledger.begin({ scope_id: 'local', principal_id: 'local_user', kind: 'delivery',
    action: 'daily-workflow:feishu_card', request_key: `${run_id}:card`, request: { run_id } }).operation;
  blocked('VALIDATION_RECOVERY_DELIVERY_EXISTS');
  fx.db.prepare('DELETE FROM workspace_operations WHERE operation_id=?').run(oldComponent.operation_id);
  const reopened = fx.call(begin).response.data;
  assert.equal(reopened.state, 'needs_analysis');
  assert.deepEqual(reopened.cursor, original.cursor);
  assert.equal(fx.call(begin).response.data.run_id, run_id);
  const closed = fx.call({ action: 'submit', run_id, analysis: semanticFor(reopened.mails) }).response.data;
  assert.deepEqual(closed.verification, { scope: 'report', ok: true });
});

const office = (name, xml) => zipSync({ [name]: Buffer.from(xml) });
function word(text) {
  const paragraph = text ? `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>` : '';
  return office('word/document.xml',
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraph}</w:body></w:document>`);
}

function cacheAttachment(fx, mailIndex, filename, bytes) {
  const local = join(fx.data, 'attachments');
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, filename), bytes);
  const row = fx.db.prepare('INSERT INTO attachments (email_id,remote_id,filename,mime_type,size,parsed_path) VALUES (?,?,?,?,?,?)')
    .run(mailIndex, filename, filename, 'application/octet-stream', Buffer.byteLength(bytes), filename);
  return Number(row.lastInsertRowid);
}

test('reading required attachment evidence makes the same submission valid without using a repair attempt', t => {
  const fx = fixture(t, 1);
  const { id: mail_index } = fx.db.prepare('SELECT id FROM emails').get();
  const attachment_id = cacheAttachment(fx, mail_index, 'review.docx', word('核对收到的材料'));
  const { run_id, report_date, mails } = fx.call({ action: 'begin' }).response.data;
  const analysis = semanticFor(mails);
  analysis.actions = [{ mail_index, disposition: 'suggest', description: '核对材料中的验收日期',
    deadline: null, evidence_refs: [`attachment:${attachment_id}`] }];
  const submit = { action: 'submit', run_id, analysis };
  const rejected = fx.call(submit, 1).response.data;
  assert.deepEqual(rejected.validation_issues, [
    { path: '/analysis/actions/0/evidence_refs', reason: 'ACTION_EVIDENCE_UNREAD' },
  ]);
  const read = fx.call({ action: 'read', run_id, section: 'attachment',
    mail_index, attachment_id, local_parse: true }).response.data;
  assert.match(read.text, /验收|核对/);
  const accepted = fx.call(submit).response.data;
  assert.deepEqual(accepted.verification, { scope: 'report', ok: true });
  const slot = JSON.parse(readFileSync(join(fx.data, 'daily-workflow', 'dates', `${report_date}.json`), 'utf8'));
  assert.equal(rejected.retryable_repair, false);
  assert.equal(slot.validation_attempts, undefined);
});

test('the latest unread evidence issue remains visible without using a repair attempt', t => {
  const fx = fixture(t, 1);
  const { id: mail_index } = fx.db.prepare('SELECT id FROM emails').get();
  const attachment_id = cacheAttachment(fx, mail_index, 'notes.txt', '合成验收证据');
  const { run_id, report_date, mails } = fx.call({ action: 'begin' }).response.data;
  const analysis = semanticFor(mails);
  const submit = { action: 'submit', run_id, analysis };
  const incorrect = { ...submit, analysis: { ...analysis, shards: [{ shard_index: 0, summary: '多余摘要' }] } };
  assert.equal(fx.call(incorrect, 1).response.data.retryable_repair, true);
  analysis.actions = [{ mail_index, disposition: 'suggest', description: '核对材料中的验收日期',
    deadline: null, evidence_refs: [`attachment:${attachment_id}`] }];
  const unread = fx.call(submit, 1).response.data;
  const issue = unread.validation_issues[0];
  assert.equal(issue.reason, 'ACTION_EVIDENCE_UNREAD');
  const status = { action: 'status', run_id };
  assert.deepEqual(fx.call(status).response.data.last_validation_issue, issue);
  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  const backlog = fx.onDate({ action: 'status' }, tomorrow).unfinished_reports;
  assert.deepEqual(backlog.find(item => item.run_id === run_id).last_validation_issue, issue);
  fx.call(incorrect, 1);
  assert.equal(fx.call(status).response.data.last_validation_issue.rule, 'UNEXPECTED_SHARD_SUMMARIES');
  fx.call({ action: 'read', run_id, section: 'attachment', mail_index, attachment_id });
  assert.equal(fx.call(submit).response.data.verification.ok, true);
  const current = JSON.parse(readFileSync(join(fx.data, 'daily-workflow', 'dates', `${report_date}.json`)));
  assert.equal(current.validation_attempts, 1);
});

test('a read reference from the wrong mail is a repairable input error', t => {
  const fx = fixture(t, 2);
  const { run_id, mails } = fx.call({ action: 'begin' }).response.data;
  const analysis = semanticFor(mails);
  analysis.actions = [{ mail_index: mails[0].mail_index, disposition: 'suggest', description: '核对这封邮件的日期',
    deadline: null, evidence_refs: [mails[1].evidence_ref] }];
  const submit = { action: 'submit', run_id, analysis };
  const wrong = fx.call(submit, 1).response.data;
  assert.deepEqual(wrong.validation_issues, [
    { path: '/analysis/actions/0/evidence_refs', reason: 'ACTION_EVIDENCE_WRONG_SOURCE' },
  ]);
  assert.equal(wrong.retryable_repair, true);
  assert.deepEqual(fx.call({ action: 'status', run_id }).response.data.last_validation_issue, wrong.validation_issues[0]);
  analysis.actions[0].evidence_refs = [mails[0].evidence_ref];
  assert.equal(fx.call(submit).response.data.verification.ok, true);
});

test('an older knowledge evidence rejection is revalidated after reading the same attachment', t => {
  const fx = fixture(t, 1);
  const { id: mail_index } = fx.db.prepare('SELECT id FROM emails').get();
  const attachment_id = cacheAttachment(fx, mail_index, 'policy.docx', word('发布材料执行复核'));
  const { run_id, report_date, mails } = fx.call({ action: 'begin' }).response.data;
  const analysis = semanticFor(mails);
  const ref = `attachment:${attachment_id}`;
  analysis.knowledge_proposals = [{ proposal_id: 'review_policy', claim: '发布材料执行复核',
    scope: 'personal', type: 'formal_rule', evidence_refs: [ref], reuse_reason: '用于后续复核',
    validity: { expected_valid_days: null, valid_until: null, review_after: null, basis_refs: [ref], basis: '持续执行' } }];
  const file = join(fx.data, 'daily-workflow', 'dates', `${report_date}.json`);
  const slot = JSON.parse(readFileSync(file, 'utf8'));
  saveDailyWorkflowSlot({ ...slot, validation_attempts: 1, last_rejection: {
    hash: contentDigest(analysis), data: { failure_stage: 'validate', business_write_started: false, retryable_repair: true,
      validation_issues: [{ path: '/analysis/knowledge_proposals/0', reason: 'ANALYSIS_IDENTITY_MISMATCH' }],
      next_action: { action: 'submit', args: { run_id } } },
  } }, { data: fx.data });
  fx.call({ action: 'read', run_id, section: 'attachment', mail_index, attachment_id, local_parse: true });
  const submitted = fx.call({ action: 'submit', run_id, analysis }).response.data;
  assert.deepEqual(submitted.verification, { scope: 'report', ok: true });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).validation_attempts, 1);
});

test('identical knowledge input errors replay without spending another repair attempt', t => {
  const fx = fixture(t, 1);
  const { run_id, report_date, mails } = fx.call({ action: 'begin' }).response.data;
  const analysis = semanticFor(mails);
  const ref = mails[0].evidence_ref;
  const proposal = { proposal_id: 'review_policy', claim: '发布材料执行复核',
    scope: 'personal', type: 'formal_rule', evidence_refs: [ref], reuse_reason: '用于后续复核',
    validity: { expected_valid_days: null, valid_until: null, review_after: null, basis_refs: [ref], basis: '持续执行' } };
  const submit = { action: 'submit', run_id, analysis };
  analysis.knowledge_proposals = [proposal, { ...proposal }];
  const first = fx.call(submit, 1).response.data;
  assert.equal(first.retryable_repair, true);
  assert.deepEqual(fx.call(submit, 1).response.data, first);
  assert.deepEqual(first.validation_issues, [
    { path: '/analysis/knowledge_proposals/1/proposal_id', reason: 'KNOWLEDGE_PROPOSAL_ID_DUPLICATE' },
  ]);
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${report_date}.json`);
  const old = JSON.parse(readFileSync(slotPath, 'utf8'));
  old.last_rejection.data.validation_issues = [
    { path: '/analysis/knowledge_proposals/1', reason: 'ANALYSIS_IDENTITY_MISMATCH' },
  ];
  saveDailyWorkflowSlot(old, { data: fx.data });
  assert.deepEqual(fx.call(submit, 1).response.data, first);
  assert.equal(JSON.parse(readFileSync(slotPath, 'utf8')).validation_attempts, 1);
  analysis.knowledge_proposals = [{ ...proposal, evidence_refs: [] }];
  const second = fx.call(submit, 1).response.data;
  assert.equal(second.retryable_repair, false);
  assert.deepEqual(fx.call(submit, 1).response.data, second);
  assert.deepEqual(second.validation_issues, [
    { path: '/analysis/knowledge_proposals/0/evidence_refs', reason: 'KNOWLEDGE_EVIDENCE_REQUIRED' },
  ]);
  analysis.knowledge_proposals = [proposal];
  assert.equal(fx.call(submit).response.data.verification.ok, true);
});

test('unread action references cannot hide a later input error', t => {
  const fx = fixture(t, 1);
  const { id: mail_index } = fx.db.prepare('SELECT id FROM emails').get();
  const attachmentId = cacheAttachment(fx, mail_index, 'notes.txt', '合成证据');
  const { run_id, mails } = fx.call({ action: 'begin' }).response.data;
  const analysis = semanticFor(mails);
  const common = { mail_index, disposition: 'suggest', deadline: null };
  analysis.actions = Array.from({ length: 12 }, (_, index) => ({
    ...common, description: `核对验收信息 ${index + 1}`, evidence_refs: [`attachment:${attachmentId}`],
  }));
  analysis.actions.push({ ...common, description: '核对原始用户标识', evidence_refs: ['mail:999999'] });
  const rejected = fx.call({ action: 'submit', run_id, analysis }, 1).response.data;
  assert.deepEqual(rejected.validation_issues, [
    { path: '/analysis/actions/12/evidence_refs', reason: 'ACTION_EVIDENCE_WRONG_SOURCE' },
  ]);
  assert.equal(rejected.retryable_repair, true);
});

test('changed cached attachment text must be read again from the beginning', t => {
  const fx = fixture(t, 1);
  const { id: mail_index } = fx.db.prepare('SELECT id FROM emails').get();
  const attachment_id = cacheAttachment(fx, mail_index, 'notes.txt', '旧版验收备注');
  const { run_id, mails } = fx.call({ action: 'begin' }).response.data;
  const read = { action: 'read', run_id, section: 'attachment', mail_index, attachment_id };
  const first = fx.call({ ...read, max_chars: 2 }).response.data;
  assert.equal(first.text, '旧版');
  const page = { action: first.next_action.action, ...first.next_action.args };
  assert.equal(fx.call(page).response.data.text, '验收');
  const analysis = semanticFor(mails);
  analysis.actions = [{ mail_index, disposition: 'suggest', description: '核对合成验收材料',
    deadline: null, evidence_refs: [`attachment:${attachment_id}`] }];
  const submit = { action: 'submit', run_id, analysis };
  writeFileSync(join(fx.data, 'attachments', 'notes.txt'), '新版验收详细备注');
  const stale = fx.call(submit, 1).response;
  assert.equal(stale.code, 'SOURCE_NOT_AVAILABLE');
  assert.equal(stale.data.reason_code, 'ATTACHMENT_CHANGED_AFTER_READ');
  assert.equal(stale.data.next_action.args.local_parse, false);
  const continuation = fx.call(page, 1).response;
  assert.equal(continuation.data.reason_code, 'ATTACHMENT_CHANGED_AFTER_READ');
  assert.equal(continuation.data.next_action.args.offset, 0);
  const newer = fx.call({ action: stale.data.next_action.action, ...stale.data.next_action.args });
  assert.equal(newer.response.data.text, '新版验收详细备注');
  assert.equal(fx.call(submit).response.data.verification.ok, true);
});

test('a locally parsed attachment with shorter or empty replacement text restarts at zero',
  { skip: process.platform === 'win32' }, t => {
    const fx = fixture(t, 1);
    const { id: mail_index } = fx.db.prepare('SELECT id FROM emails').get();
    const attachment_id = cacheAttachment(fx, mail_index, 'notes.pdf', '%PDF-1.7\nSYNTHETIC');
    const toolBin = join(fx.home, 'fixture-bin');
    mkdirSync(toolBin);
    const setText = text => writeFileSync(join(toolBin, 'pdftotext'),
      ['#!/bin/sh', '/bin/cat >/dev/null', `printf "${text}\\014"`, ''].join('\n'), { mode: 0o755 });
    const call = (input, expected = 0) => fx.call(input, expected, 'daily-workflow', ['--input', '-'], { PATH: toolBin }).response;
    const { run_id, mails } = call({ action: 'begin' }).data;
    const read = { action: 'read', section: 'attachment', run_id, mail_index, attachment_id, local_parse: true };
    setText('旧验收材料'.repeat(50));
    const first = call({ ...read, max_chars: 100 }).data;
    assert.equal(first.next_offset, 100);
    for (const text of ['短', '']) {
      setText(text);
      const stale = call({ action: first.next_action.action, ...first.next_action.args }, 1);
      assert.equal(stale.data.reason_code, 'ATTACHMENT_CHANGED_AFTER_READ');
      assert.deepEqual(stale.data.next_action, { action: 'read', args: { ...first.next_action.args, offset: 0 } });
    }
    setText('新版验收意见');
    assert.match(call(read).data.text, /新版验收意见/);
    assert.equal(call({ action: 'submit', run_id, analysis: semanticFor(mails) }).data.verification.ok, true);
  });

test('daily parses cached DOCX, PPTX and PDF, and seals only verified attachment text', { skip: process.platform === 'win32' }, (t) => {
  const fx = fixture(t, 1);
  writeFileSync(join(fx.home, 'config.toml'), '[daily-delivery]\narchive_mail = true\n');
  const { id: mail_index } = fx.db.prepare('SELECT id FROM emails').get();
  const local = join(fx.data, 'attachments');
  const save = (filename, bytes) => cacheAttachment(fx, mail_index, filename, bytes);
  const docx = save('notice.docx', word('征集材料😀'));
  const pptx = save('overview.pptx', office('ppt/slides/slide1.xml', '<p:sld xmlns:a="a" xmlns:p="p"><a:t>项目简报</a:t></p:sld>'));
  const pdf = save('text.pdf', '%PDF-1.7\nTEXT-LAYER');
  const scanned = save('scan.pdf', '%PDF-1.7\nSCANNED');
  const mismatched = save('mismatch.docx', '%PDF-1.7\nTEXT-LAYER');
  const image = save('scan.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const toolBin = join(fx.home, 'fixture-bin');
  mkdirSync(toolBin);
  const stub = ['#!/bin/sh', '[ "$3" = - ] && [ "$4" = - ] || exit 1', 'case "$(/bin/cat)" in',
    `*TEXT-LAYER) printf "页一${'验'.repeat(500)}\\014\\014页三\\014" ;;`, '*SCANNED) printf "\\014" ;;', '*) exit 1 ;;', 'esac', ''].join('\n');
  writeFileSync(join(toolBin, 'pdftotext'), stub, { mode: 0o755 });
  const call = (input, path = toolBin) => fx.call(input, 0, 'daily-workflow', ['--input', '-'], { PATH: path }).response.data;
  const { run_id, mails } = call({ action: 'begin' });
  assert.deepEqual(mails[0].attachments.map(item => [item.attachment_id, item.read_mode]),
    [[docx, 'docx'], [pptx, 'pptx'], [pdf, 'pdf'], [scanned, 'pdf'], [mismatched, 'docx'], [image, 'ocr_required']]);
  const read = (attachment_id, options = {}, path) => call({ action: 'read', run_id, section: 'attachment',
    mail_index, attachment_id, local_parse: true, ...options }, path);

  const first = read(docx, { max_chars: 2 });
  assert.equal(first.text, '征集');
  assert.equal(first.next_offset, 2);
  assert.equal(first.source_scope, 'read_time_only');
  assert.match(call({ action: first.next_action.action, ...first.next_action.args, max_chars: 8 }).text, /材料😀/);
  assert.match(read(pptx).text, /项目简报/);
  const full = read(pdf);
  assert.match(full.text, /\[p1\]\n页一[\s\S]*\[p3\]\n页三/);
  assert.deepEqual(full.pages_returned, [1, 3]);
  assert.equal(full.pages_without_text, 1);
  const clipped = read(pdf, { max_bytes: 2100 });
  assert.equal(clipped.truncated, true);
  assert.ok(clipped.next_offset > 0);
  assert.deepEqual(clipped.pages_returned, [1]);
  assert.equal(clipped.pages_kept, 1);
  assert.equal('page_spans' in clipped, false);
  assert.equal(read(pdf, {}, join(fx.home, 'no-tools')).reason, 'pdf_tool_missing');
  assert.equal(read(scanned).reason, 'ocr_required');
  assert.equal(read(mismatched).reason, 'attachment_format_mismatch');

  const submit = { action: 'submit', run_id, analysis: semanticFor(mails) };
  const runDirectory = join(fx.data, 'daily-workflow', 'runs', run_id);
  const noticePath = join(local, 'notice.docx');
  const currentNotice = word('更新材料😀');
  writeFileSync(noticePath, currentNotice);
  const stale = fx.call(submit, 1, 'daily-workflow', ['--input', '-'], { PATH: toolBin }).response;
  assert.equal(stale.code, 'SOURCE_NOT_AVAILABLE');
  assert.equal(stale.data.reason_code, 'ATTACHMENT_CHANGED_AFTER_READ');
  assert.equal(stale.data.attachment_id, docx);
  assert.deepEqual(stale.data.next_action, { action: 'read', args: {
    run_id, section: 'attachment', mail_index, attachment_id: docx, offset: 0, local_parse: true,
  } });
  assert.equal(existsSync(join(runDirectory, 'evidence.json')), false);
  assert.equal(call({ action: stale.data.next_action.action, ...stale.data.next_action.args, max_chars: 2 }).text, '更新');
  assert.match(read(docx, { offset: 2, max_chars: 8 }).text, /材料😀/);
  const accepted = call(submit);
  assert.deepEqual(accepted.verification, { scope: 'report', ok: true });
  const evidence = JSON.parse(readFileSync(join(runDirectory, 'evidence.json'), 'utf8'));
  const attachments = evidence.refs.filter(ref => ref.source_kind === 'attachment');
  assert.deepEqual(attachments.filter(ref => ref.read_ranges.length).map(ref => ref.source_observation.format), ['docx', 'pptx', 'pdf']);
  assert.equal(attachments.find(ref => ref.attachment_id === docx).read_ranges.length, 2);

  const finish = { action: 'finish', run_id, mode: 'configured_delivery',
    approved_components: accepted.allowed_delivery, delivery_authorization_hash: accepted.delivery_authorization_hash };
  writeFileSync(noticePath, word('再次修改'));
  const rejected = fx.call(finish, 1, 'daily-workflow', ['--input', '-'], { PATH: toolBin }).response;
  assert.equal(rejected.code, 'SOURCE_FINGERPRINT_MISMATCH');
  assert.equal(fx.db.prepare('SELECT archived_at FROM emails WHERE id=?').get(mail_index).archived_at, null);
  assert.equal(existsSync(join(runDirectory, 'manifest.json')), false);
  const deliveryBlock = {
    reason_code: 'SOURCE_FINGERPRINT_MISMATCH', attachment_id: docx,
    recovery: 'restore_attachment_and_retry_finish',
  };
  assert.deepEqual(rejected.data.delivery_block, deliveryBlock);
  const blocked = call({ action: 'status', run_id });
  assert.equal(blocked.state, 'analysis_ready');
  assert.deepEqual(blocked.delivery_block, deliveryBlock);
  assert.equal(blocked.next_action, null);
  const report = call({ action: 'finish', run_id, mode: 'report_only' });
  assert.equal(report.report.summary, '合成报告');
  assert.deepEqual(report.verification, { scope: 'report', ok: true });
  writeFileSync(noticePath, currentNotice);
  const delivered = call(finish);
  assert.equal(delivered.verification.ok, true);
  assert.equal(delivered.effects.archive_mail.archived, 1);
  assert.equal(existsSync(join(runDirectory, 'manifest.json')), true);
  assert.equal(call({ action: 'status', run_id }).delivery_block, undefined);
  writeFileSync(noticePath, word('已交付后修改'));
  assert.equal(call(finish).state, 'finished');
});

test('a changed DOCX rejects a stale continuation and seals only the restarted read', { skip: process.platform === 'win32' }, (t) => {
  const fx = fixture(t, 1);
  const { id: mail_index } = fx.db.prepare('SELECT id FROM emails').get();
  const filename = 'notice.docx';
  const attachment_id = cacheAttachment(fx, mail_index, filename, word('旧版甲乙😀'));
  const { run_id, mails } = fx.call({ action: 'begin' }).response.data;
  const read = { action: 'read', run_id, section: 'attachment', mail_index, attachment_id, local_parse: true, max_chars: 2 };
  const first = fx.call(read).response.data;
  assert.equal(first.text, '旧版');
  assert.equal(first.next_offset, 2);

  writeFileSync(join(fx.data, 'attachments', filename), word('新版丙丁😀'));
  const continued = fx.call({ action: first.next_action.action, ...first.next_action.args }, 1).response;
  assert.equal(continued.code, 'SOURCE_NOT_AVAILABLE');
  assert.equal(continued.data.reason_code, 'ATTACHMENT_CHANGED_AFTER_READ');
  assert.equal(continued.data.attachment_id, attachment_id);
  const restart = continued.data.next_action;
  assert.equal(restart.action, 'read');
  assert.equal(restart.args.run_id, run_id);
  assert.equal(restart.args.section, 'attachment');
  assert.equal(restart.args.mail_index, mail_index);
  assert.equal(restart.args.attachment_id, attachment_id);
  assert.equal(restart.args.local_parse, true);
  assert.equal(restart.args.offset, 0);

  const submit = { action: 'submit', run_id, analysis: semanticFor(mails) };
  const stale = fx.call(submit, 1).response;
  assert.equal(stale.code, 'SOURCE_NOT_AVAILABLE');
  assert.equal(stale.data.reason_code, 'ATTACHMENT_CHANGED_AFTER_READ');
  assert.equal(stale.data.attachment_id, attachment_id);
  const newFirst = fx.call({ action: restart.action, ...restart.args, max_chars: 2 }).response.data;
  assert.equal(newFirst.text, '新版');
  const newSecond = fx.call({ action: newFirst.next_action.action, ...newFirst.next_action.args, max_chars: 8 }).response.data;
  assert.match(newSecond.text, /^丙丁😀/);
  assert.equal(newSecond.file_sha256, newFirst.file_sha256);
  assert.notEqual(newFirst.file_sha256, first.file_sha256);
  assert.deepEqual(fx.call(submit).response.data.verification, { scope: 'report', ok: true });

  const evidence = JSON.parse(readFileSync(join(fx.data, 'daily-workflow', 'runs', run_id, 'evidence.json'), 'utf8'));
  const attachment = evidence.refs.find(ref => ref.attachment_id === attachment_id);
  assert.equal(attachment.source_observation.raw_sha256, newFirst.file_sha256);
  assert.deepEqual(attachment.read_ranges.map(({ start, end }) => [start, end]),
    [[newFirst.start_offset, newFirst.end_offset], [newSecond.start_offset, newSecond.end_offset]]);
});

test('discarding stale attachment evidence preserves other reads and lets the run report a gap', { skip: process.platform === 'win32' }, (t) => {
  const fx = fixture(t, 1);
  const { id: mail_index } = fx.db.prepare('SELECT id FROM emails').get();
  const filename = 'notice.docx';
  const attachment_id = cacheAttachment(fx, mail_index, filename, word('原有附件材料'));
  const retainedId = cacheAttachment(fx, mail_index, 'retained.docx', word('另一份已读材料'));
  const { run_id, mails } = fx.call({ action: 'begin' }).response.data;
  const read = { action: 'read', run_id, section: 'attachment', mail_index, attachment_id, local_parse: true, offset: 0, max_chars: 2 };
  const first = fx.call(read).response.data;
  assert.equal(first.text, '原有');
  assert.equal(fx.call({ action: first.next_action.action, ...first.next_action.args }).response.data.text, '附件');
  assert.match(fx.call({ ...read, attachment_id: retainedId, max_chars: 50 }).response.data.text, /另一份已读材料/);
  const body = fx.call({ action: 'read', run_id, section: 'body', mail_index, max_chars: 11 }).response.data;
  assert.equal(body.start_offset, mails[0].preview_end);
  assert.equal(body.end_offset, body.start_offset + 11);

  writeFileSync(join(fx.data, 'attachments', filename), word(''));
  const unavailable = fx.call(read).response.data;
  assert.equal(unavailable.availability, 'not_parsed');
  const analysis = semanticFor(mails);
  analysis.messages[0].evidence_gaps = ['notice.docx 更新后没有可提取文字'];
  const submit = { action: 'submit', run_id, analysis };
  assert.equal(fx.call(submit, 1).response.data.reason_code, 'ATTACHMENT_CHANGED_AFTER_READ');

  rmSync(join(fx.data, 'attachments', filename));
  const missing = fx.call(submit, 1).response;
  assert.equal(missing.data.reason_code, 'ATTACHMENT_CHANGED_AFTER_READ');
  assert.equal(missing.data.attachment_id, attachment_id);

  const outsideMail = insertInbound(fx.db, { subject: '窗口外的合成邮件' });
  const outsideAttachment = cacheAttachment(fx, outsideMail, 'outside.docx', word('窗口外材料'));
  const discard = { action: 'discard_attachment_evidence', run_id, attachment_id };
  const discarded = fx.call(discard).response.data;
  assert.equal(discarded.state, 'needs_analysis');
  assert.equal(discarded.discarded_receipts, 2);
  assert.equal(fx.call(discard).response.data.discarded_receipts, 0);
  assert.equal(fx.call({ ...discard, attachment_id: outsideAttachment }, 1).response.code, 'SOURCE_NOT_AVAILABLE');
  assert.equal(fx.call({ action: 'status', run_id }).response.data.state, 'needs_analysis');
  assert.deepEqual(fx.call(submit).response.data.verification, { scope: 'report', ok: true });

  const evidencePath = join(fx.data, 'daily-workflow', 'runs', run_id, 'evidence.json');
  const sealedBytes = readFileSync(evidencePath, 'utf8');
  const { refs } = JSON.parse(sealedBytes);
  assert.deepEqual(refs.find(ref => ref.attachment_id === attachment_id).read_ranges, []);
  assert.equal(refs.find(ref => ref.attachment_id === retainedId).read_ranges.length, 1);
  const bodyRange = refs.find(ref => ref.ref_id === body.evidence_ref).read_ranges.find(range => range.start === body.start_offset);
  assert.deepEqual(bodyRange, { start: body.start_offset, end: body.end_offset, text: body.text });
  assert.equal(fx.call({ ...discard, attachment_id: retainedId }, 1).response.code, 'DAILY_ALREADY_ANALYZED');
  assert.equal(readFileSync(evidencePath, 'utf8'), sealedBytes);
});

test('portable pages, body offsets, semantic submission and local verification share one run', (t) => {
  const fx = fixture(t, 14);
  const first = fx.call({ action: 'begin', max_bytes: 6000 });
  assert.equal(first.response.data.state, 'needs_analysis');
  assert.equal(first.response.data.counts.total, 14);
  assert.ok(first.bytes <= 6000);
  const run_id = first.response.data.run_id;
  const mails = [...first.response.data.mails];
  let next = first.response.data.next_action;
  while (next.action === 'read') {
    const page = fx.call({ action: next.action, ...next.args });
    assert.ok(page.bytes <= 6000);
    mails.push(...page.response.data.mails);
    next = page.response.data.next_action;
  }
  assert.equal(next.action, 'submit');
  assert.equal(mails.length, 14);
  assert.equal(new Set(mails.map(mail => mail.mail_index)).size, 14);
  assert.equal(mails[0].preview_end, 800);
  const body = fx.call({ action: 'read', run_id, section: 'body', mail_index: mails[0].mail_index, max_chars: 23 }).response;
  assert.equal(body.data.start_offset, 800);
  assert.equal(body.data.end_offset, 823);
  assert.equal(body.data.text, Array.from(fx.text).slice(800, 823).join(''));
  assert.equal(body.data.evidence_ref, `mail:${mails[0].mail_index}`);
  assert.doesNotMatch(JSON.stringify([first.response, body]), /read_receipt|session_ref|context_fingerprint/);
  const analysis = semanticFor(mails);
  const submit = { action: 'submit', run_id, analysis };
  const rejected = fx.call({ ...submit, analysis: { ...analysis, messages: [] } }, 1).response;
  assert.equal(rejected.code, 'INVALID_ARGUMENT');
  assert.equal(rejected.data.business_write_started, false);
  assert.equal(rejected.data.retryable_repair, true);
  const accepted = fx.call(submit).response.data;
  assert.equal(accepted.state, 'analysis_ready');
  assert.deepEqual(accepted.verification, { scope: 'report', ok: true });
  assert.equal(accepted.report.summary, '合成报告');
  assert.equal(accepted.next_action, null);
  assert.equal(fx.call(submit).response.data.replayed, true);
  const finished = fx.call({ action: 'finish', run_id }).response;
  assert.equal(finished.data.state, 'analysis_ready');
  assert.equal(finished.data.verification.scope, 'report');
  assert.equal(finished.data.verification.ok, true);
  assert.equal(finished.data.report.summary, '合成报告');
  assert.equal(fx.call(undefined, 1, 'daily', []).response.code, 'DAILY_WORKFLOW_OWNED');
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline=?').get('daily').count, 1);
});

test('a committed report window stays discoverable across Shanghai midnight without reopening the cursor', (t) => {
  const fx = fixture(t, 1);
  const firstDay = '2026-08-27T23:59:50+08:00';
  const nextDay = '2026-08-28T00:00:05+08:00';
  const original = fx.onDate({ action: 'begin' }, firstDay);
  const readBefore = fx.onDate({ action: 'status', run_id: original.run_id }, nextDay);
  assert.deepEqual(readBefore.next_action, { action: 'begin', args: { run_id: original.run_id } });
  const current = fx.onDate({ action: 'begin' }, nextDay);
  assert.equal(current.state, 'empty');
  assert.notEqual(current.run_id, original.run_id);
  assert.deepEqual(current.unfinished_reports.map(report => report.run_id), [original.run_id]);
  const resumed = fx.onDate({ action: 'begin', run_id: original.run_id }, nextDay);
  assert.deepEqual(resumed.cursor, original.cursor);
  assert.deepEqual(resumed.mails, original.mails);
  const closed = fx.onDate({ action: 'submit', run_id: original.run_id, analysis: semanticFor(resumed.mails) }, nextDay);
  assert.deepEqual(closed.verification, { scope: 'report', ok: true });
  assert.deepEqual(closed.allowed_delivery, []);
  assert.equal(closed.report.report_date, '2026-08-27');
  assert.equal(closed.next_action, null);
  const status = fx.onDate({ action: 'status' }, nextDay);
  assert.deepEqual(status.unfinished_reports ?? [], []);
  assert.equal(fx.db.prepare("SELECT last_run_id FROM pipeline_cursors WHERE pipeline='daily'").get().last_run_id, current.run_id);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 2);
});

test('verified task candidates retain the matching task and expose a continuation past five items', (t) => {
  const fx = fixture(t, 1);
  const { id: emailId } = fx.db.prepare('SELECT id FROM emails').get();
  const insert = fx.db.prepare('INSERT INTO action_items (id,email_id,description,status,deadline,version) VALUES (?, ?, ?, ?, ?, ?)');
  for (let index = 1; index <= 6; index += 1)
    insert.run(index, emailId, `合成待办 ${index}`, 'pending', '2026-12-11', index);
  const { run_id, existing_tasks, task_context, mails } = fx.call({ action: 'begin' }).response.data;
  assert.equal(existing_tasks.length, 5);
  assert.equal(existing_tasks[0].description, '合成待办 1');
  assert.equal(existing_tasks[0].status, 'pending');
  assert.equal(task_context.total, 6);
  const { action, args } = task_context.next_action;
  const page = fx.call({ action, ...args }).response.data;
  assert.equal(page.existing_tasks.length, 1);
  assert.equal(page.existing_tasks[0].action_id, 6);
  assert.equal(page.existing_tasks[0].version, 6);
  assert.equal(page.existing_tasks[0].deadline, '2026-12-11');
  assert.equal(page.next_action, null);
  assert.equal(mails.length, 1);
  assert.equal(run_id, page.run_id);
  const analysis = semanticFor(mails);
  const ref = `mail:${mails[0].mail_index}`;
  const relatedTask = { mail_index: mails[0].mail_index, description: '继续合成待办 6', disposition: 'relate',
    deadline: null, existing_action: { action_id: 6, version: 6 }, evidence_refs: [ref] };
  analysis.actions.push(relatedTask);
  const submit = { action: 'submit', run_id, analysis };
  const rejected = fx.call(submit, 1).response.data;
  assert.deepEqual(rejected.validation_issues, [
    { path: '/analysis/actions/0/responsibility', reason: 'ACTION_RESPONSIBILITY_REQUIRED' },
    { path: '/analysis/actions/0/outcome', reason: 'ACTION_OUTCOME_REQUIRED' },
  ]);
  assert.equal(rejected.retryable_repair, true);
  Object.assign(relatedTask, { responsibility: { kind: 'perform', evidence_refs: [ref] }, outcome: '返回验收结论' });
  const accepted = fx.call(submit).response.data;
  assert.equal(accepted.verification.ok, true);
  assert.equal(accepted.report.actions[0].existing_action.action_id, 6);
});

test('body pages stay within the requested UTF-8 envelope and advance exact code-point ranges', (t) => {
  const fx = fixture(t, 1);
  const begin = fx.call({ action: 'begin' }).response.data;
  let input = { action: 'read', run_id: begin.run_id, section: 'body', mail_index: begin.mails[0].mail_index, max_bytes: 2300, max_chars: 8000 };
  let cursor = begin.mails[0].preview_end;
  while (input) {
    const { response: { data }, bytes } = fx.call(input);
    assert.ok(bytes <= 2300, `receipt is ${bytes} bytes`);
    assert.equal(data.start_offset, cursor);
    assert.ok(data.end_offset > cursor);
    assert.equal(data.text, Array.from(fx.text).slice(cursor, data.end_offset).join(''));
    cursor = data.end_offset;
    input = data.next_action && { action: data.next_action.action, ...data.next_action.args };
  }
  assert.equal(cursor, Array.from(fx.text).length);
});

test('large attachment lists continue separately when the handoff record would exceed its budget', (t) => {
  const fx = fixture(t, 1);
  const { id: emailId } = fx.db.prepare('SELECT id FROM emails').get();
  const insert = fx.db.prepare('INSERT INTO attachments (email_id,remote_id,filename,mime_type,size) VALUES (?, ?, ?, ?, ?)');
  for (let index = 0; index < 50; index += 1)
    insert.run(emailId, `fixture-${index}`, `第${index}份${'合成验收材料'.repeat(10)}.txt`, 'text/plain', 20);
  const begin = fx.call({ action: 'begin', max_bytes: 5500 });
  assert.ok(begin.bytes <= 5500);
  const [mail] = begin.response.data.mails;
  assert.equal(mail.attachment_count, 50);
  let next = mail.attachments_next_action;
  const ids = [];
  while (next) {
    const { response, bytes } = fx.call({ action: next.action, ...next.args });
    assert.ok(bytes <= 5500);
    assert.equal(response.side_effects.local_write, false);
    ids.push(...response.data.attachments.map(item => item.attachment_id));
    next = response.data.next_action;
  }
  assert.deepEqual(ids, Array.from({ length: 50 }, (_, index) => index + 1));
});

test('submit pages all P0, P1 and P2 decision records within the CLI envelope budget', (t) => {
  const fx = fixture(t, 23);
  fx.db.prepare("UPDATE classifications SET level='P0' WHERE email_id=22").run();
  fx.db.prepare("UPDATE classifications SET level='P2' WHERE email_id=23").run();
  let { data: handoff } = fx.call({ action: 'begin' }).response;
  const mails = [...handoff.mails];
  while (handoff.next_action.action === 'read') {
    const { action, args } = handoff.next_action;
    handoff = fx.call({ action, ...args }).response.data;
    mails.push(...handoff.mails);
  }
  const analysis = semanticFor(mails);
  for (const decision of analysis.messages) decision.interpretation = '合成事实'.repeat(35);
  Object.assign(analysis.messages.at(-1), { risk: '合成阻塞风险', evidence_gaps: ['工单状态未核实'] });
  const submit = { action: 'submit', run_id: handoff.run_id, analysis };
  const clipped = fx.call({ ...submit, max_bytes: 512 }, 1).response;
  assert.equal(clipped.code, 'OUTPUT_BUDGET_TOO_SMALL');
  assert.equal(clipped.data.business_write_started, true);
  assert.equal(clipped.data.next_action.action, 'status');
  assert.equal(clipped.data.next_action.args.run_id, handoff.run_id);
  assert.ok(clipped.data.next_action.args.max_bytes > 512);
  const receipt = fx.call({ ...submit, max_bytes: 3900 });
  const { report, report_has_more, report_next_action } = receipt.response.data;
  assert.ok(receipt.bytes <= 3900);
  assert.equal(receipt.response.data.replayed, true);
  assert.equal(report.priorities[0].mail_index, 22);
  assert.equal(report_has_more, true);
  const clippedPage = fx.call({ action: 'read', ...report_next_action.args, max_bytes: 512 }, 1).response;
  assert.equal(clippedPage.code, 'OUTPUT_BUDGET_TOO_SMALL');
  assert.equal(clippedPage.data.state, 'analysis_ready');
  assert.deepEqual(clippedPage.data.verification, { scope: 'report', ok: true });
  assert.equal(clippedPage.data.next_action.args.offset, report_next_action.args.offset);
  const groups = { priority: [...report.priorities], other_message: [...report.other_messages] };
  let next = report_next_action;
  while (next) {
    const { response, bytes } = fx.call({ action: next.action, ...next.args });
    assert.ok(bytes <= 3900);
    assert.equal(response.side_effects.local_write, false);
    for (const record of response.data.report_records) groups[record.kind].push(record.value);
    next = response.data.report_next_action;
  }
  assert.deepEqual(groups.priority.map(record => record.mail_index), [22, ...Array.from({ length: 21 }, (_, index) => index + 1)]);
  assert.equal(groups.other_message[0].risk, '合成阻塞风险');
  assert.deepEqual(groups.other_message[0].evidence_gaps, ['工单状态未核实']);
});

test('an earlier report hash can be verified before building the full report from its sealed analysis', (t) => {
  const fx = fixture(t, 1);
  const { run_id, report_date, mails } = fx.call({ action: 'begin' }).response.data;
  const accepted = fx.call({ action: 'submit', run_id, analysis: semanticFor(mails) }).response.data;
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${report_date}.json`);
  const legacyPath = join(fx.data, 'daily-workflow', 'runs', run_id, 'report.json');
  const slot = JSON.parse(readFileSync(slotPath, 'utf8'));
  const { other_messages: _allMail, connections: _connections, ...legacyReport } = accepted.report;
  const legacyBytes = JSON.stringify(legacyReport);
  writeFileSync(legacyPath, legacyBytes);
  delete slot.report_version;
  slot.report_hash = contentDigest(legacyReport);
  writeFileSync(slotPath, JSON.stringify(slot));
  assert.equal(fx.call({ action: 'status', run_id }).response.data.report.summary, accepted.report.summary);
  assert.deepEqual(fx.call({ action: 'finish', run_id }).response.data.report, accepted.report);
  assert.equal(readFileSync(legacyPath, 'utf8'), legacyBytes);
});

test('interrupted completion after seal writes advertises the original run recovery in its receipt', (t) => {
  const fx = fixture(t, 1);
  const { run_id, mails } = fx.call({ action: 'begin' }).response.data;
  fx.db.exec(`CREATE TRIGGER fixture_analysis_completed BEFORE INSERT ON pipeline_run_events
    WHEN NEW.event_name='analysis_completed' BEGIN SELECT RAISE(ABORT, 'isolated completion fault'); END`);
  const { code, data } = fx.call({ action: 'submit', run_id, analysis: semanticFor(mails) }, 1).response;
  assert.equal(code, 'DAILY_ANALYSIS_WRITE_INCOMPLETE');
  assert.equal(data.failure_stage, 'write');
  assert.equal(data.business_write_started, true);
  assert.deepEqual(data.next_action, { action: 'begin', args: { run_id } });
  fx.db.exec('DROP TRIGGER fixture_analysis_completed');
  const recovered = fx.call({ action: data.next_action.action, ...data.next_action.args }).response.data;
  assert.equal(recovered.run_id, run_id);
  assert.equal(recovered.verification.ok, true);
  assert.equal(recovered.report.summary, '合成报告');
});

test('a snapshot failure before analysis does not advertise a safe submit retry', t => {
  const fx = fixture(t, 1, '合成正文');
  const { run_id, mails } = fx.call({ action: 'begin' }).response.data;
  const { analysisInput, agentAnalysis } = dailyWorkflowRunPaths(run_id, { data: fx.data });
  writeFileSync(analysisInput, '{}');
  const rejected = fx.call({ action: 'submit', run_id, analysis: semanticFor(mails) }, 1).response;
  assert.equal(rejected.code, 'DAILY_SNAPSHOT_MISMATCH');
  assert.equal(rejected.data.failure_stage, undefined);
  assert.equal(rejected.data.business_write_started, undefined);
  assert.deepEqual(rejected.data.next_action, { action: 'status', args: { run_id } });
  assert.equal(existsSync(agentAnalysis), false);
});

test('bodyless mail stays in the ordered snapshot and does not contribute body evidence', (t) => {
  const fx = fixture(t);
  writeFileSync(join(fx.home, 'config.toml'), '[user]\nemail = "daily-fixture@example.test"\n');
  const emptyIndex = insertInbound(fx.db, { subject: '空正文' });
  fx.db.prepare("UPDATE emails SET api_mid='empty-body',text_body='',html_body='' WHERE id=?").run(emptyIndex);
  insertInbound(fx.db, { subject: '有正文', text_body: '合成正文' });
  const { run_id, mails } = fx.call({ action: 'begin' }).response.data;
  assert.equal(mails.length, 2);
  assert.equal(mails.find(mail => mail.mail_index === emptyIndex).total_chars, 0);
  const read = fx.call({ action: 'read', run_id, section: 'body', mail_index: emptyIndex }).response.data;
  assert.equal(read.text, '');
  assert.equal(read.next_action, null);
  assert.equal(fx.call({ action: 'submit', run_id, analysis: semanticFor(mails) }).response.data.state, 'analysis_ready');
  assert.equal(fx.call({ action: 'finish', run_id }).response.data.report.counts.total, 2);
});

test('shard parts extending beyond a preview need a matching read before sealing', (t) => {
  const fx = fixture(t);
  const classify = fx.db.prepare("INSERT INTO classifications (email_id,level,classified_by) VALUES (?,'P1','rule')");
  const long = insertInbound(fx.db, { subject: '合成分片长正文', text_body: '读'.repeat(2100) });
  classify.run(long);
  for (let index = 0; index < 60; index += 1) classify.run(insertInbound(fx.db, { text_body: '合'.repeat(795) }));
  let page = fx.call({ action: 'begin', run_id: reserveOldWindow(fx), max_bytes: 48000 }).response.data;
  const { run_id, analysis_plan } = page;
  assert.equal(analysis_plan.state, 'sharded');
  const mails = [...page.mails];
  while (page.next_action.action === 'read') {
    page = fx.call({ action: 'read', ...page.next_action.args }).response.data;
    mails.push(...page.mails);
  }
  const submit = { action: 'submit', run_id, analysis: { ...semanticFor(mails),
    shards: Array.from({ length: analysis_plan.required_shards }, (_, index) => ({ shard_index: index, summary: '合成分片材料' })),
  } };
  assert.equal(page.analysis_plan.required_shard_summaries, analysis_plan.required_shards);
  assert.deepEqual(page.analysis_template.shards, submit.analysis.shards.map(({ shard_index }) => ({ shard_index, summary: '' })));
  const invalid = shards => fx.call({ ...submit, analysis: { ...submit.analysis, shards } }, 1).response.data;
  const expected_count = analysis_plan.required_shards;
  const issue = { path: '/analysis/shards', reason: 'ORDERED_SHARDS_REQUIRED', expected_count };
  assert.deepEqual(invalid([]).validation_issues, [{ ...issue, rule: 'SHARD_SUMMARY_COUNT_MISMATCH', actual_count: 0 }]);
  const reversed = [...submit.analysis.shards].reverse();
  const misordered = invalid(reversed);
  assert.deepEqual(misordered.validation_issues, [{ ...issue, rule: 'SHARD_SUMMARY_ORDER_MISMATCH', actual_count: expected_count,
    expected_shard_indices: submit.analysis.shards.map(({ shard_index }) => shard_index),
    actual_shard_indices: reversed.map(({ shard_index }) => shard_index),
  }]);
  assert.equal(misordered.repair, undefined);
  const summaries = submit.analysis.shards.map(({ shard_index }) => ({ shard_index, summary: 's' }));
  summaries[0].summary = 's'.repeat(7999);
  const limit = analysis_plan.max_shard_summary_chars;
  assert.equal(limit, 16000);
  const serializedLength = items => Array.from(JSON.stringify(items.map(({ summary }) => summary))).length;
  summaries[1].summary = 's'.repeat(limit - serializedLength(summaries) + 1);
  assert.equal(serializedLength(summaries), limit);
  summaries[1].summary += 's';
  assert.deepEqual(invalid(summaries).validation_issues, [
    { path: '/analysis/shards', reason: 'SHARD_SUMMARY_BUDGET_EXCEEDED', limit, actual_chars: limit + 1 },
  ]);
  summaries[1].summary = summaries[1].summary.slice(0, -1);
  submit.analysis.shards = summaries;
  const rejected = fx.call(submit, 1).response;
  assert.equal(rejected.code, 'DAILY_SHARD_READ_REQUIRED');
  assert.equal(rejected.data.next_action.args.mail_index, long);
  const { action, args } = rejected.data.next_action;
  const read = fx.call({ action, ...args }).response.data;
  assert.equal(read.start_offset, 800);
  assert.equal(read.end_offset, 1500);
  const accepted = fx.call(submit, 0).response.data;
  assert.equal(accepted.state, 'analysis_ready');
  const report = fx.call({ action: 'finish', run_id, max_bytes: 65536 }).response.data.report;
  assert.deepEqual(report.shard_summaries, submit.analysis.shards);
});


test('an older unfinished report page starts exclusively before the date in its continuation', t => {
  const fx = fixture(t);
  const expected = [];
  for (let day = 18; day <= 24; day += 1) {
    insertInbound(fx.db);
    expected.unshift(fx.onDate({ action: 'begin' }, `2026-08-${day}T02:00:00Z`).run_id);
  }
  const first = fx.call({ action: 'status' }).response.data;
  assert.equal(first.unfinished_reports_has_more, true);
  assert.deepEqual(first.unfinished_reports.map(report => report.run_id), expected.slice(0, 5));
  const { action, args } = first.unfinished_reports_next_action;
  const second = fx.call({ action, ...args }).response.data;
  assert.deepEqual(second.unfinished_reports.map(report => report.run_id), expected.slice(5));
  assert.equal(second.unfinished_reports_has_more, false);
  assert.equal(second.unfinished_reports_next_action, null);
  const empty = fx.call({ action: 'status', unfinished_reports_before: '2026-08-18' }).response.data;
  assert.deepEqual(empty.unfinished_reports, []);
  assert.equal(empty.unfinished_reports_next_action, null);
  assert.equal(fx.call({ action: 'status', unfinished_reports_before: '2026-02-31' }, 1).response.code, 'INVALID_ARGUMENT');
  assert.equal(fx.call({ action: 'status', unfinished_reports_before: '2026-08-18', run_id: expected.at(-1) }, 1).response.code,
    'INVALID_ARGUMENT');
  const explicit = fx.call({ action: 'status', run_id: expected.at(-1) }).response.data;
  assert.equal(explicit.run_id, expected.at(-1));
  assert.equal(explicit.unfinished_reports, undefined);
});

test('nested attachment and task continuations survive a smaller handoff budget and P2 stays in the report', t => {
  const fx = fixture(t, 1);
  const { id: mailIndex } = fx.db.prepare('SELECT id FROM emails').get();
  fx.db.prepare("UPDATE classifications SET level='P2' WHERE email_id=?").run(mailIndex);
  const addTask = fx.db.prepare('INSERT INTO action_items (id,email_id,description,status,deadline,version) VALUES (?,?,?,?,?,?)');
  const addAttachment = fx.db.prepare('INSERT INTO attachments (email_id,remote_id,filename,mime_type,size) VALUES (?,?,?,?,?)');
  for (let index = 1; index <= 12; index += 1) {
    addTask.run(index, mailIndex, `合成待办${index}` + '信息'.repeat(190), 'pending', null, 1);
    addAttachment.run(mailIndex, `nested-${index}`, `附件${index}-${'材料'.repeat(85)}.txt`, 'text/plain', 23);
  }
  const small = fx.call({ action: 'begin', max_bytes: 512 }, 1).response;
  assert.equal(small.code, 'OUTPUT_BUDGET_TOO_SMALL');
  const handoff = fx.call({ action: 'begin', ...small.data.next_action.args, max_bytes: 5500 }).response.data;
  assert.equal(handoff.run_id, small.data.next_action.args.run_id);
  for (const [continuation, field, key] of [
    [handoff.mails[0].attachments_next_action, 'attachments', 'attachment_id'],
    [handoff.task_context.next_action, 'existing_tasks', 'action_id'],
  ]) {
    const values = [];
    let next = continuation;
    while (next) {
      const { bytes, response: { data } } = fx.call({ action: next.action, ...next.args });
      assert.ok(bytes <= 5500);
      values.push(...data[field].map(record => record[key]));
      next = data.next_action;
    }
    assert.deepEqual(values, Array.from({ length: 12 }, (_, index) => index + 1));
  }
  const analysis = semanticFor(handoff.mails);
  Object.assign(analysis.messages[0], { risk: 'P2 风险活动待确认' });
  analysis.actions = [{ mail_index: mailIndex, description: '核对合成项目', disposition: 'suggest',
    deadline: null, evidence_refs: ['attachment:1'] }];
  const submit = { action: 'submit', run_id: handoff.run_id, analysis };
  const invalid = fx.call(submit, 1).response;
  assert.deepEqual(invalid.data.validation_issues, [
    { path: '/analysis/actions/0/mail_index', reason: 'ANALYSIS_ACTION_PROVENANCE_FAILED' },
  ]);
  analysis.actions = [];
  const accepted = fx.call(submit).response.data;
  assert.equal(accepted.verification.ok, true);
  assert.equal(accepted.report.other_messages[0].risk, 'P2 风险活动待确认');
});

test('daily can retain and seal 257 mandatory body receipts on the original run', t => {
  const fx = fixture(t, 257, 'a'.repeat(801));
  let page = fx.call({ action: 'begin', run_id: reserveOldWindow(fx), max_bytes: 65536 }).response.data;
  const { run_id, report_date, analysis_plan } = page;
  const mails = [...page.mails];
  while (page.next_action.action === 'read') {
    page = fx.call({ action: 'read', ...page.next_action.args }).response.data;
    mails.push(...page.mails);
  }
  assert.equal(mails.length, 257);
  assert.equal(analysis_plan.required_body_reads, 257);
  assert.ok(analysis_plan.max_evidence_receipts >= 257);
  const reads = fx.onDate(mails.map(({ mail_index }) => ({
    action: 'read', section: 'body', run_id, mail_index, offset: 800, max_chars: 1,
  })), `${report_date}T02:00:00Z`);
  assert.equal(reads.length, 257);
  assert.ok(reads.every(read => read.end_offset === 801));
  const analysis = { ...semanticFor(mails), shards: Array.from({ length: analysis_plan.required_shards },
    (_, index) => ({ shard_index: index, summary: '合成证据结果' })) };
  const result = fx.call({ action: 'submit', run_id, analysis }).response.data;
  assert.equal(result.run_id, run_id);
  assert.equal(result.verification.ok, true);
  const sealed = JSON.parse(readFileSync(join(fx.data, 'daily-workflow', 'runs', run_id, 'evidence.json'), 'utf8'));
  assert.equal(sealed.refs.filter(ref => ref.read_ranges.some(({ end }) => end === 801)).length, 257);
});

test('daily drains the frozen inbound backlog through consecutive windows without duplicate or missing mail', t => {
  const fx = fixture(t, 86, 'body');
  fx.db.prepare("UPDATE emails SET direction='outbound' WHERE id IN (2, 43, 85, 86)").run();
  const expectedIds = fx.db.prepare("SELECT id FROM emails WHERE direction='inbound' ORDER BY id").all().map(row => row.id);
  const first = fx.call({ action: 'begin', max_bytes: 65536 }).response.data;
  assert.equal(first.counts.total, 40);
  assert.equal(first.remaining_inbound, 42);
  assert.equal(first.next_batch_action, undefined);
  const early = fx.call({ action: 'begin', after_run_id: first.run_id }, 1).response;
  assert.equal(early.code, 'DAILY_BATCH_NOT_READY');
  const lateId = insertInbound(fx.db);
  const covered = [];
  let page = first;
  for (const [index, expectedCount] of [40, 40, 2].entries()) {
    assert.equal(page.counts.total, expectedCount);
    assert.equal(page.report_date, first.report_date);
    const ids = page.mails.map(mail => mail.mail_index);
    assert.equal(ids.length, expectedCount);
    covered.push(...ids);
    const sealed = fx.call({ action: 'submit', run_id: page.run_id, analysis: semanticFor(page.mails) }).response.data;
    assert.equal(sealed.verification.ok, true);
    assert.equal(sealed.remaining_inbound, expectedIds.length - covered.length);
    if (index === 2) {
      assert.equal(sealed.next_batch_action, undefined);
      break;
    }
    const resume = { action: 'begin', args: { after_run_id: page.run_id } };
    assert.deepEqual(sealed.next_batch_action, resume);
    const prior = page;
    const after = { action: resume.action, ...resume.args, max_bytes: 65536 };
    page = fx.call(after).response.data;
    assert.equal(page.after_run_id, prior.run_id);
    assert.notEqual(page.run_id, prior.run_id);
    assert.equal(page.cursor.start_exclusive, prior.cursor.end_inclusive);
    assert.equal(fx.call(after).response.data.run_id, page.run_id);
    assert.equal(fx.call({ action: 'status', run_id: page.run_id }).response.data.run_id, page.run_id);
  }
  assert.deepEqual(covered, expectedIds);
  assert.equal(new Set(covered).size, expectedIds.length);
  assert.equal(page.cursor.end_inclusive, 86);
  assert.equal(fx.call({ action: 'begin' }).response.data.run_id, first.run_id);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 3);
  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  const second = fx.onDate({ action: 'begin' }, tomorrow);
  assert.equal(second.cursor.start_exclusive, 86);
  assert.equal(second.counts.total, 1);
  assert.equal(second.mails[0].mail_index, lateId);
});

test('authorized batches keep separate vault digests and one complete daily note', t => {
  const fx = fixture(t, 41, 'body');
  const vault = join(fx.home, 'vault');
  mkdirSync(vault);
  writeFileSync(join(fx.home, 'config.toml'), [
    '[obsidian]', `vault_path = ${JSON.stringify(vault)}`, 'email_dir = "digests"', 'daily_notes_dir = "journal"',
    'daily_digest = true', '[daily-delivery]', 'obsidian = true', 'archive_mail = true', '',
  ].join('\n'));
  const first = fx.call({ action: 'begin', max_bytes: 65536 }).response.data;
  assert.equal(first.counts.total, 40);
  const approve = page => {
    const data = fx.call({ action: 'submit', run_id: page.run_id, analysis: semanticFor(page.mails) }).response.data;
    return { action: 'finish', run_id: page.run_id, mode: 'configured_delivery',
      approved_components: data.allowed_delivery, delivery_authorization_hash: data.delivery_authorization_hash };
  };
  const firstApproval = approve(first);
  const firstFinish = fx.call(firstApproval).response.data;
  assert.equal(firstFinish.verification.ok, true);
  const next = fx.call({ action: 'begin', after_run_id: first.run_id }).response.data;
  const nextApproval = approve(next);
  const stale = fx.call({ ...nextApproval, delivery_authorization_hash: firstApproval.delivery_authorization_hash }, 1).response;
  assert.equal(stale.code, 'DAILY_DELIVERY_AUTHORIZATION_CHANGED');
  const finish = fx.call(nextApproval).response.data;
  assert.equal(finish.verification.ok, true);
  assert.equal(finish.effects.archive_mail.archived, 1);
  const datePrefix = first.report_date.replaceAll('-', '');
  assert.equal(readdirSync(join(vault, 'digests')).filter(name => name.startsWith(`${datePrefix}-`)).length, 2);
  const note = readFileSync(join(vault, 'journal', `${first.report_date}.md`), 'utf8');
  assert.match(note, /邮件速览：41 封/);
  assert.ok(note.includes(first.run_id));
  assert.ok(note.includes(next.run_id));
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS count FROM emails WHERE archived_at IS NOT NULL').get().count, 41);

  const stored = runId => fx.db.prepare('SELECT delivery_status, markdown_path FROM daily_reports WHERE run_id=?').get(runId);
  const original = stored(first.run_id);
  assert.ok(original.markdown_path);
  assert.notEqual(original.markdown_path, stored(next.run_id).markdown_path);
  const reconcile = { action: 'reconcile', run_id: first.run_id };
  fx.db.prepare('DELETE FROM daily_reports WHERE run_id=?').run(first.run_id);
  assert.equal(fx.call(reconcile).response.data.verification.ok, true);
  assert.deepEqual(stored(first.run_id), original);
  const manifestOf = runId => dailyWorkflowRunPaths(runId, { data: fx.data }).artifactManifest;
  const firstManifest = JSON.parse(readFileSync(manifestOf(first.run_id), 'utf8'));
  const nextManifest = JSON.parse(readFileSync(manifestOf(next.run_id), 'utf8'));
  for (const mismatched of [nextManifest, { ...firstManifest, files: nextManifest.files }]) {
    writeFileSync(manifestOf(first.run_id), JSON.stringify(mismatched));
    fx.db.prepare("UPDATE daily_reports SET delivery_status='failed' WHERE run_id=?").run(first.run_id);
    assert.equal(fx.call(reconcile).response.data.verification.ok, true);
    assert.deepEqual(stored(first.run_id), original);
  }
  fx.db.prepare('UPDATE daily_reports SET markdown_path=? WHERE run_id=?')
    .run(nextManifest.files.markdown[0], first.run_id);
  assert.equal(fx.call(reconcile).response.data.verification.ok, true);
  assert.equal(stored(first.run_id).markdown_path, null);
  const runtime = { data: fx.data, obsidianOut: join(fx.data, 'obsidian-output'),
    obsidianArchive: join(fx.data, 'obsidian-archive') };
  writeFileSync(manifestOf(first.run_id), JSON.stringify(firstManifest));
  const rebuildWebui = () => {
    fx.db.exec('DELETE FROM daily_reports');
    assert.equal(backfillDailyReportsIfEmpty(fx.db, { runtime }), 2);
  };
  rebuildWebui();
  assert.deepEqual(stored(first.run_id), original);
  assert.equal(stored(next.run_id).markdown_path, nextManifest.files.markdown[0]);
  rmSync(manifestOf(next.run_id));
  rebuildWebui();
  assert.equal(stored(next.run_id).markdown_path, null);
  assert.deepEqual(stored(first.run_id), original);
});

test('staged delivery and reconcile cannot attach an archive from another run', t => {
  const fx = fixture(t, 1, 'body');
  const vault = join(fx.home, 'vault');
  mkdirSync(vault);
  writeFileSync(join(fx.home, 'config.toml'), [
    '[obsidian]', `vault_path = ${JSON.stringify(vault)}`, 'email_dir = "digests"', 'daily_digest = true',
    '[daily-delivery]', 'obsidian = true', '',
  ].join('\n'));
  const first = fx.call({ action: 'begin' }).response.data;
  const { run_id } = first;
  const submitted = fx.call({ action: 'submit', run_id, analysis: semanticFor(first.mails) }).response.data;
  const archive = join(fx.data, 'obsidian-archive');
  const runtime = dailyWorkflowRunPaths(run_id, { data: fx.data, obsidianArchive: archive });
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  const { filename } = buildMarkdownArtifact({
    briefing: read(runtime.agentBrief), analysis: read(runtime.agentAnalysis),
    context: read(runtime.analysisContext), evidence: read(runtime.analysisEvidence), dailyWorkflowPresentation: true,
  });
  mkdirSync(archive, { recursive: true });
  writeFileSync(join(archive, filename), '---\nrun_id: another-synthetic-run\n---\n');
  const finish = { action: 'finish', run_id, mode: 'configured_delivery',
    approved_components: submitted.allowed_delivery, delivery_authorization_hash: submitted.delivery_authorization_hash };
  const pending = fx.call(finish, 2).response.data;
  assert.equal(pending.state, 'reconcile');
  assert.ok(existsSync(join(runtime.obsidianOut, filename)));
  const current = () => fx.db.prepare('SELECT markdown_path FROM daily_reports WHERE run_id=?').get(run_id).markdown_path;
  assert.equal(current(), null);
  assert.equal(fx.call({ action: 'reconcile', run_id }, 2).response.data.verification.ok, false);
  assert.equal(current(), null);
});

test('a reserved batch survives a stop before slot creation and a later interruption before cursor commit', t => {
  const fx = fixture(t, 41, 'body');
  const today = new Date().toISOString();
  const yesterday = new Date(Date.now() - 86400000).toISOString();
  const first = fx.onDate({ action: 'begin', max_bytes: 65536 }, yesterday);
  fx.onDate({ action: 'submit', run_id: first.run_id, analysis: semanticFor(first.mails) }, yesterday);
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${first.report_date}.json`);
  const previous = JSON.parse(readFileSync(slotPath, 'utf8'));
  const reserved = `daily-wf-${first.report_date}-00000000-0000-4000-8000-000000000002`;
  const after = { action: 'begin', after_run_id: first.run_id };
  const { catchup_end_index: _cutoff, ...withoutCutoff } = previous;
  saveDailyWorkflowSlot({ ...withoutCutoff, next_batch_run_id: reserved }, { data: fx.data });
  assert.equal(fx.onDate({ action: 'status', run_id: first.run_id }, today).next_batch_action, undefined);
  fx.onDate(after, today, 'DAILY_WORKFLOW_STATE_INVALID');
  saveDailyWorkflowSlot({ ...previous, next_batch_run_id: reserved }, { data: fx.data });
  assert.deepEqual(fx.onDate({ action: 'status', run_id: first.run_id }, today).next_batch_action,
    { action: 'begin', args: { after_run_id: first.run_id } });
  const nextDateBegin = () => fx.onDate({ action: 'begin' }, today, 'DAILY_RESERVED_BATCH_PENDING');
  const legacyBegin = () => fx.call(undefined, 1, 'daily', [], { ZYMAIL_TEST_NOW: today }).response;
  const originalBatch = { action: 'begin', args: { after_run_id: first.run_id } };
  assert.deepEqual(nextDateBegin().data.next_action, originalBatch);
  const legacy = legacyBegin();
  assert.equal(legacy.code, 'DAILY_RESERVED_BATCH_PENDING');
  assert.deepEqual(legacy.data.next_action, originalBatch);
  const { analysisInput } = dailyWorkflowRunPaths(reserved, { data: fx.data });
  mkdirSync(analysisInput, { recursive: true });
  fx.call(after, 1);
  const cursor = () => fx.db.prepare("SELECT committed_index FROM pipeline_cursors WHERE pipeline='daily'").get().committed_index;
  assert.equal(cursor(), 40);
  const status = fx.call({ action: 'status', run_id: reserved }).response.data;
  assert.equal(status.state, 'starting');
  assert.deepEqual(status.next_action, { action: 'begin', args: { run_id: reserved } });
  assert.deepEqual(nextDateBegin().data.next_action, originalBatch);
  fx.db.prepare("UPDATE pipeline_runs SET created_at='2026-01-01T00:00:00.000Z' WHERE run_id=?").run(reserved);
  assert.equal(legacyBegin().code, 'DAILY_RESERVED_BATCH_PENDING');
  assert.equal(cursor(), 40);
  rmSync(analysisInput, { recursive: true });

  const retried = fx.onDate(after, today);
  assert.equal(retried.run_id, reserved);
  assert.equal(retried.report_date, first.report_date);
  assert.equal(retried.cursor.start_exclusive, 40);
  assert.equal(retried.cursor.end_inclusive, 41);
  assert.equal(cursor(), 41);
  const pending = fx.onDate({ action: 'status' }, today).unfinished_reports;
  assert.deepEqual(pending.map(report => report.run_id), [reserved]);
  const report = fx.onDate({ action: 'submit', run_id: reserved, analysis: semanticFor(retried.mails) }, today);
  assert.equal(report.verification.ok, true);
  assert.deepEqual(report.allowed_delivery, []);
  assert.equal(report.remaining_inbound, 0);
  const newMail = insertInbound(fx.db);
  const current = fx.onDate({ action: 'begin' }, today);
  assert.notEqual(current.report_date, first.report_date);
  assert.deepEqual(current.mails.map(mail => mail.mail_index), [newMail]);
});

test('a blocked delivery keeps its verified local report and same-day follow-up discoverable', t => {
  const fx = fixture(t, 41, 'body');
  const first = fx.call({ action: 'begin', max_bytes: 65536 }).response.data;
  const { run_id, report_date } = first;
  const sealed = fx.call({ action: 'submit', run_id, analysis: semanticFor(first.mails) }).response.data;
  const slot = JSON.parse(readFileSync(join(fx.data, 'daily-workflow', 'dates', `${report_date}.json`), 'utf8'));
  saveDailyWorkflowSlot({ ...slot, state: 'blocked', reason_code: 'DAILY_DEPLOY_VERIFICATION_FAILED' }, { data: fx.data });
  for (const action of ['status', 'begin']) {
    const result = fx.call({ action, run_id }, 2).response.data;
    assert.equal(result.state, 'blocked');
    assert.deepEqual(result.verification, { scope: 'report', ok: true });
    assert.deepEqual(result.allowed_delivery, []);
    assert.deepEqual(result.next_batch_action, sealed.next_batch_action);
    const clipped = fx.call({ action, run_id, max_bytes: 512 }, 1).response;
    assert.equal(clipped.code, 'OUTPUT_BUDGET_TOO_SMALL');
    assert.equal(clipped.data.reason_code, 'DAILY_DEPLOY_VERIFICATION_FAILED');
    assert.equal(clipped.data.run_id, run_id);
    const { action: resume, args } = clipped.data.next_action;
    assert.ok(args.max_bytes > 512);
    assert.equal(fx.call({ action: resume, ...args }, 2).response.data.verification.ok, true);
  }
  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  assert.equal(fx.onDate({ action: 'status', run_id }, tomorrow).next_batch_action, undefined);
  const { action, args } = sealed.next_batch_action;
  assert.equal(fx.call({ action, ...args }).response.data.mails[0].mail_index, 41);
});

test('missing report rows are restored with the original batch numbers in either order', t => {
  const fx = fixture(t, 41, 'body');
  const first = fx.call({ action: 'begin', max_bytes: 65536 }).response.data;
  const sealed = fx.call({ action: 'submit', run_id: first.run_id, analysis: semanticFor(first.mails) }).response.data;
  fx.db.prepare('DELETE FROM daily_reports WHERE run_id=?').run(first.run_id);
  const child = fx.call({ action: sealed.next_batch_action.action, ...sealed.next_batch_action.args }).response.data;
  fx.call({ action: 'submit', run_id: child.run_id, analysis: semanticFor(child.mails) });
  const batch = runId => fx.db.prepare('SELECT batch_seq FROM daily_reports WHERE run_id=?').get(runId).batch_seq;
  assert.equal(batch(child.run_id), 2);
  fx.call({ action: 'finish', run_id: first.run_id, mode: 'report_only' });
  assert.equal(batch(first.run_id), 1);
  assert.equal(batch(child.run_id), 2);
  fx.db.prepare('UPDATE daily_reports SET batch_seq=1 WHERE run_id=?').run(child.run_id);
  fx.call({ action: 'finish', run_id: child.run_id, mode: 'report_only' });
  assert.equal(batch(child.run_id), 2);
});

test('an older unclaimed continuation yields to the next date without resetting the cursor', t => {
  const fx = fixture(t, 41, 'body');
  const yesterday = new Date(Date.now() - 86400000).toISOString();
  const first = fx.onDate({ action: 'begin', max_bytes: 65536 }, yesterday);
  fx.onDate({ action: 'submit', run_id: first.run_id, analysis: semanticFor(first.mails) }, yesterday);
  const old = fx.call({ action: 'status', run_id: first.run_id }).response.data;
  assert.equal(old.next_batch_action, undefined);
  const after = { action: 'begin', after_run_id: first.run_id };
  const denied = fx.call(after, 1).response;
  assert.equal(denied.code, 'DAILY_RUN_EXPIRED');
  assert.equal(denied.data.reason_code, 'HISTORICAL_BATCH_UNRESERVED');
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 1);
  const today = fx.call({ action: 'begin' }).response.data;
  assert.equal(today.cursor.start_exclusive, 40);
  assert.deepEqual(today.mails.map(mail => mail.mail_index), [41]);
  const stale = fx.call(after, 1).response;
  assert.equal(stale.code, 'DAILY_RUN_EXPIRED');
  assert.deepEqual(stale.data.next_action, { action: 'begin', args: {} });
  assert.equal(fx.call({ action: 'begin' }).response.data.run_id, today.run_id);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 2);
});

test('a previously blocked, committed large plan can reopen on its original fingerprint', t => {
  const fx = fixture(t, 430, 'a'.repeat(800));
  const result = fx.call({ action: 'begin', run_id: reserveOldWindow(fx) });
  const { run_id, report_date } = result.response.data;
  const folder = join(fx.data, 'daily-workflow', 'runs', run_id);
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${report_date}.json`);
  const briefingPath = join(folder, 'briefing.json');
  const inputPath = join(folder, 'input.json');
  const originalBriefing = readFileSync(briefingPath, 'utf8');
  const pack = JSON.parse(readFileSync(inputPath, 'utf8'));
  pack.analysis_plan = planDailyAnalysisShards({ pack });
  assert.equal(pack.analysis_plan.state, 'too_large');
  writeFileSync(inputPath, JSON.stringify(pack));
  const slot = JSON.parse(readFileSync(slotPath, 'utf8'));
  Object.assign(slot, { state: 'blocked', reason_code: 'ANALYSIS_PLAN_TOO_LARGE' });
  writeFileSync(slotPath, JSON.stringify(slot));
  const lookup = fx.call({ action: 'status', run_id }).response.data;
  assert.equal(lookup.next_action.action, 'begin');
  let resumed = fx.call({ action: 'begin', run_id, max_bytes: 65536 }).response.data;
  const { analysis_plan } = resumed;
  assert.equal(resumed.state, 'needs_analysis');
  assert.equal(resumed.run_id, run_id);
  assert.ok(analysis_plan.required_shards <= 8);
  assert.equal(analysis_plan.required_body_reads, 0);
  assert.equal(readFileSync(briefingPath, 'utf8'), originalBriefing);
  assert.equal(JSON.parse(readFileSync(slotPath, 'utf8')).fingerprint, slot.fingerprint);
  const mails = [...resumed.mails];
  while (resumed.next_action.action === 'read') {
    resumed = fx.call({ action: 'read', ...resumed.next_action.args }).response.data;
    mails.push(...resumed.mails);
  }
  const analysis = { ...semanticFor(mails), shards: Array.from({ length: analysis_plan.required_shards },
    (_, index) => ({ shard_index: index, summary: '合成分片结果' })) };
  const sealed = fx.call({ action: 'submit', run_id, analysis }).response.data;
  assert.equal(sealed.run_id, run_id);
  assert.equal(sealed.verification.ok, true);
  assert.equal(sealed.counts.total, 430);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline='daily'").get().n, 1);
});

test('failed analysis preparation leaves the cursor at its previous position', t => {
  const fx = fixture(t, 1);
  const { report_date } = fx.call({ action: 'status' }).response.data;
  const { run_id } = reserveDailyWorkflowSlot(report_date, '', { data: fx.data });
  const inputPath = join(fx.data, 'daily-workflow', 'runs', run_id, 'input.json');
  mkdirSync(inputPath, { recursive: true });

  fx.call({ action: 'begin', run_id }, 1);
  assert.deepEqual({ ...fx.db.prepare("SELECT status,start_index,end_index FROM pipeline_runs WHERE run_id=?").get(run_id) },
    { status: 'staging', start_index: 0, end_index: 1 });
  assert.equal(fx.db.prepare("SELECT committed_index FROM pipeline_cursors WHERE pipeline='daily'").get().committed_index, 0);
  const status = fx.call({ action: 'status', run_id }).response.data;
  assert.deepEqual(status.next_action, { action: 'begin', args: { run_id } });

  const late = insertInbound(fx.db);
  rmSync(inputPath, { recursive: true });
  const retry = fx.call({ action: 'begin', run_id }).response.data;
  assert.equal(retry.run_id, run_id);
  assert.equal(retry.cursor.end_inclusive, 1);
  assert.equal(retry.remaining_inbound, 0);
  assert.notEqual(retry.cursor.end_inclusive, late);
});


test('an already committed window above the request limit remains explicit in the report backlog', t => {
  const fx = fixture(t, 1201, 'body');
  const runtime = { data: fx.data };
  const day = '2026-08-27';
  const slot = reserveDailyWorkflowSlot(day, '', runtime);
  const { run_id } = slot;
  const run = beginPipelineRun(fx.db, 'daily', { runId: run_id });
  const paths = dailyWorkflowRunPaths(run_id, runtime);
  mkdirSync(paths.folder, { recursive: true });
  const briefing = buildDailyBriefing({ emails: loadLocalInboundEmails(fx.db, run), date: day, run });
  briefing.cursor.committed = true;
  const pack = buildDailyAnalysisPack(briefing);
  const snapshot = [JSON.stringify(briefing), JSON.stringify(pack)];
  writeFileSync(paths.agentBrief, snapshot[0]);
  writeFileSync(paths.analysisInput, snapshot[1]);
  commitPipelineRun(fx.db, run, { briefingPath: paths.agentBrief });
  saveDailyWorkflowSlot({ ...slot, state: 'needs_analysis', counts: pack.counts, cursor: briefing.cursor }, runtime);

  const byId = fx.call({ action: 'status', run_id }, 2).response;
  assert.equal(byId.code, 'ANALYSIS_PLAN_TOO_LARGE');
  assert.equal(byId.data.analysis_capacity.max_mails, 1200);
  assert.equal(byId.data.analysis_capacity.snapshot_retained, true);
  assert.equal(byId.data.next_action, null);
  const backlog = fx.call({ action: 'status' }).response.data.unfinished_reports;
  assert.deepEqual(backlog, [byId.data]);
  assert.deepEqual(fx.call({ action: 'begin', run_id }, 2).response.data, byId.data);
  assert.deepEqual([readFileSync(paths.agentBrief, 'utf8'), readFileSync(paths.analysisInput, 'utf8')], snapshot);
  assert.equal(fx.db.prepare("SELECT committed_index FROM pipeline_cursors WHERE pipeline='daily'").get().committed_index, 1201);
});

test('report projections attach presentation_hints on first page, omit under tight budget, and keep report-v2.json hash unchanged', t => {
  const fx = fixture(t, 3, 'body');
  fx.db.prepare("UPDATE classifications SET level = 'P0' WHERE email_id = 1").run();
  fx.db.prepare("UPDATE classifications SET level = 'P2' WHERE email_id = 3").run();
  const { run_id, mails } = fx.call({ action: 'begin' }).response.data;
  const analysis = {
    summary: '端到端提示投影测试'.repeat(20),
    connections: [],
    knowledge_proposals: [],
    messages: [
      { mail_index: mails[0].mail_index, facts: ['P0事实'], interpretation: 'P0解读', risk: '核心风险', action_state: 'required', knowledge_assessment: { decision: 'not_reusable', reason: 'test' } },
      { mail_index: mails[1].mail_index, facts: ['P1事实'], interpretation: 'P1解读', evidence_gaps: ['附件缺口'], action_state: 'optional', knowledge_assessment: { decision: 'not_reusable', reason: 'test' } },
      { mail_index: mails[2].mail_index, facts: ['P2事实'], interpretation: 'P2解读', risk: 'P2提级风险', action_state: 'none', knowledge_assessment: { decision: 'not_reusable', reason: 'test' } },
    ],
    actions: [
      { mail_index: mails[1].mail_index, disposition: 'suggest', priority: 'normal', description: 'P1 建议', outcome: null, responsibility: null, evidence_refs: [`mail:${mails[1].mail_index}`], existing_action: null, deadline: null, deadline_sources: [] },
      { mail_index: mails[0].mail_index, disposition: 'create', priority: 'high', description: 'P0 待办', outcome: '完成', responsibility: { kind: 'perform', evidence_refs: [`mail:${mails[0].mail_index}`] }, evidence_refs: [`mail:${mails[0].mail_index}`], existing_action: null, deadline: '2026-08-29', deadline_sources: [{ date: '2026-08-29', role: 'self_review', ref_id: `mail:${mails[0].mail_index}`, applies_to: 'P0 待办' }] },
    ],
  };
  const submitRes = fx.call({ action: 'submit', run_id, analysis }).response.data;
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${submitRes.report_date}.json`);
  const reportPath = join(fx.data, 'daily-workflow', 'runs', run_id, 'report-v2.json');
  const sealedHash = JSON.parse(readFileSync(slotPath, 'utf8')).report_hash;
  const sealedReportBytes = readFileSync(reportPath, 'utf8');
  assert.ok(submitRes.presentation_hints);
  assert.deepEqual(submitRes.presentation_hints.promoted_p2_indexes, [mails[2].mail_index]);
  assert.deepEqual(submitRes.presentation_hints.action_order_indexes, [1, 0]);

  const finishRes = fx.call({ action: 'finish', run_id, mode: 'report_only' }).response.data;
  assert.deepEqual(finishRes.presentation_hints, submitRes.presentation_hints);

  const page0 = fx.call({ action: 'read', run_id, section: 'report', offset: 0, max_bytes: 16384 }).response.data;
  assert.deepEqual(page0.presentation_hints, submitRes.presentation_hints);
  const page1 = fx.call({ action: 'read', run_id, section: 'report', offset: 4 * 1024 * 1024, max_bytes: 16384 }).response.data;
  assert.equal(page1.presentation_hints, undefined);
  assert.equal(page1.presentation_hints_omitted, undefined);

  // Under a tight max_bytes that can fit a fragment without hints but not with hints, hints are omitted
  const homeDir = join(fx.home, 'test-home');
  let degraded = null;
  for (let candidate = 760; candidate <= 1160; candidate += 40) {
    const res = spawnSync(process.execPath, [cli, 'daily-workflow', '--input', '-', '--agent-json'], {
      env: { ...process.env, HOME: homeDir, ZYMAIL_HOME: fx.home, XDG_DATA_HOME: homeDir, NODE_ENV: 'test' },
      input: JSON.stringify({ action: 'read', run_id, section: 'report', offset: 0, max_bytes: candidate }),
      encoding: 'utf8',
      timeout: 15_000,
    });
    const parsed = JSON.parse(res.stdout);
    if (res.status === 0 && parsed.data?.presentation_hints_omitted === true) {
      degraded = parsed.data;
      break;
    }
  }
  assert.ok(degraded, 'expected tight budget degradation to trigger presentation_hints_omitted: true');
  assert.equal(degraded.presentation_hints, undefined);
  assert.equal(degraded.presentation_hints_omitted, true);
  assert.equal(JSON.parse(readFileSync(slotPath, 'utf8')).report_hash, sealedHash);
  assert.equal(readFileSync(reportPath, 'utf8'), sealedReportBytes);
});
