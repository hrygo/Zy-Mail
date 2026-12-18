import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const testRoot = mkdtempSync(join(tmpdir(), 'daily-workflow-recovery-'));
Object.assign(process.env, { HOME: testRoot, ZYMAIL_HOME: testRoot, XDG_DATA_HOME: testRoot });
after(() => rmSync(testRoot, { recursive: true, force: true }));
const { cleanupFixture, createCliFixture, createFakeLarkCli, insertInbound } = await import('./helpers/cli-fixtures.js');
const { buildFeishuEnvelope } = await import('../src/artifacts/builders.js');

const cli = resolve(import.meta.dirname, '../bin/zy-mail.js');
const command = ['daily-workflow', '--input', '-', '--agent-json'];
const date = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);

function slotFile(fx) {
  return join(fx.data, 'daily-workflow', 'dates', `${date}.json`);
}

function fixture(t, delivery = false) {
  const fx = createCliFixture();
  t.after(() => cleanupFixture(fx));
  const home = join(fx.home, 'test-home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, ZYMAIL_HOME: fx.home, XDG_DATA_HOME: home,
    NODE_ENV: 'test' };
  const log = join(home, 'lark-calls');
  const mode = join(home, 'lark-mode');
  const configure = (writeCard, { localActions = false, tasks = false, archiveMail = false } = {}) => {
    writeFileSync(join(fx.home, 'config.toml'), [
      '[user]', 'email = "daily-fixture@example.test"', 'feishu_open_id = "ou_workflow_fixture"',
      '[feishu]', 'task_creation_enabled = true', '[daily-delivery]', `feishu_card = ${writeCard}`,
      `local_actions = ${localActions}`, `feishu_tasks = ${tasks}`, `archive_mail = ${archiveMail}`, '',
    ].join('\n'));
  };
  if (delivery) {
    configure(true);
    const { fakeBin } = createFakeLarkCli(fx.home, `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      fs.appendFileSync(process.env.FAKE_LARK_LOG, JSON.stringify(args) + '\\n');
      const mode = fs.readFileSync(process.env.FAKE_LARK_MODE, 'utf8');
      if (args.includes('+messages-send')) {
        if (mode === 'unknown') process.exit(1);
        process.stdout.write(JSON.stringify({ ok: true, data: { message_id: 'om_workflow_fixture' } }));
      } else if (args.includes('+messages-mget') && mode === 'confirmed') {
        process.stdout.write(JSON.stringify({ ok: true, data: { items: [{ message_id: 'om_workflow_fixture' }] } }));
      } else if (args[0] === 'task' && (args.includes('create') || args.includes('+create'))) {
        process.stdout.write(JSON.stringify({ ok: true, data: { guid: 'task_workflow_fixture' } }));
      } else if (args[0] === 'task' && args.includes('get') && mode === 'confirmed') {
        process.stdout.write(JSON.stringify({ ok: true, data: { task: { guid: 'task_workflow_fixture' } } }));
      } else if (args.includes('+get-my-tasks')) {
        process.stdout.write(JSON.stringify({ ok: true, data: { items: [] } }));
      } else if (args.includes('auth') && args.includes('status')) {
        process.stdout.write(JSON.stringify({ identities: { user: { openId: 'ou_workflow_fixture' } } }));
      } else process.exit(1);
    `);
    Object.assign(env, { PATH: `${fakeBin}${delimiter}${process.env.PATH}`, FAKE_LARK_LOG: log, FAKE_LARK_MODE: mode });
  }
  const run = (input, args = command) => {
    const child = spawnSync(process.execPath, [cli, ...args], { env, input: JSON.stringify(input), encoding: 'utf8', timeout: 15_000 });
    return { status: child.status, response: JSON.parse(child.stdout), stderr: child.stderr };
  };
  let originalSubmit;
  function prepare({ addAction = false, recoverInput = false, deferSubmit = false } = {}) {
    const id = insertInbound(fx.db, { subject: '合成日报',
      text_body: `合成邮件正文，请审核材料，并在 ${date} 前反馈审核结论。` });
    fx.db.prepare('UPDATE emails SET api_mid=? WHERE id=?').run('work-fixture-mid', id);
    if (addAction) fx.db.prepare("INSERT INTO classifications (email_id,level,classified_by) VALUES (?,'P1','rule')").run(id);
    const begin = run({ action: 'begin' });
    assert.equal(begin.status, 0, JSON.stringify(begin));
    const run_id = begin.response.data.run_id;
    const mail = begin.response.data.mails[0];
    const evidence = `mail:${mail.mail_index}`;
    const actions = addAction ? [{ mail_index: mail.mail_index, disposition: 'create', description: '审核本次材料并反馈结论',
      outcome: '反馈审核结论', responsibility: { kind: 'perform', evidence_refs: [evidence] }, evidence_refs: [evidence],
      deadline: date, deadline_sources: [{ date, role: 'self_review', ref_id: evidence, applies_to: '审核材料' }],
    }] : [];
    originalSubmit = { action: 'submit', run_id, analysis: {
      summary: '合成日报摘要', actions, connections: [], knowledge_proposals: [],
      messages: [{ mail_index: mail.mail_index, facts: ['合成事实'], interpretation: '用于验收',
        action_state: addAction ? 'required' : 'none', knowledge_assessment: { decision: 'not_reusable', reason: '验收数据' } }],
    } };
    if (recoverInput) {
      assert.deepEqual(begin.response.data.analysis_template, {
        summary: '', messages: [], connections: [], actions: [], knowledge_proposals: [],
      });
      const incorrect = { ...originalSubmit, analysis: { ...originalSubmit.analysis,
        shards: [{ shard_index: 0, summary: '合成的多余摘要' }],
      } };
      const first = run(incorrect).response.data;
      assert.deepEqual(first.repair, { op: 'remove', path: '/analysis/shards' });
      assert.equal(first.retryable_repair, true);
      incorrect.analysis.shards[0].shard_index = 1;
      assert.equal(run(incorrect).response.data.retryable_repair, false);
      const status = run({ action: 'status', run_id }).response.data;
      assert.equal(status.state, 'needs_analysis');
      assert.equal(status.last_validation_issue.rule, 'UNEXPECTED_SHARD_SUMMARIES');
      assert.equal(existsSync(join(fx.data, 'daily-workflow', 'runs', run_id, 'report-v2.json')), false);
    }
    if (!deferSubmit) {
      const submit = run(originalSubmit);
      assert.equal(submit.status, 0, JSON.stringify(submit));
    }
    return run_id;
  }
  return { ...fx, env, run, prepare, configure, replaySubmit: (execute = run) => execute(originalSubmit), setMode: value => writeFileSync(mode, value),
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

function onNextDate(fx, input, expectedCode) {
  const service = new URL('../src/services/daily-workflow.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runDailyWorkflow } from ${JSON.stringify(service)};
    const result = await runDailyWorkflow(${JSON.stringify(input)}, { now: new Date(Date.now() + 86400000), measure: () => 0 })
      .catch(error => {
        if (!${JSON.stringify(Boolean(expectedCode))}) throw error;
        return { code: error.code };
      });
    console.log(JSON.stringify(result));
  `], { env: fx.env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  if (expectedCode) assert.equal(result.code, expectedCode, child.stdout);
  return result;
}

test('first configured delivery blocks machine continuations and stale approved targets before any effect', t => {
  const fx = fixture(t, true);
  fx.configure(false, { localActions: true });
  const run_id = fx.prepare({ addAction: true });
  const original = fx.replaySubmit().response.data;
  assert.deepEqual(original.allowed_delivery, ['local_actions']);
  assert.deepEqual(original.delivery_targets, { local_actions: { scope: 'local' } });
  assert.equal(original.next_action, null);
  assert.match(original.delivery_authorization_hash, /^[a-f0-9]{64}$/);

  const finish = { action: 'finish', run_id, mode: 'configured_delivery' };
  assert.equal(fx.run(finish).response.code, 'DAILY_DELIVERY_APPROVAL_REQUIRED');
  fx.configure(true, { localActions: true });
  const stale = { ...finish, approved_components: original.allowed_delivery,
    delivery_authorization_hash: original.delivery_authorization_hash };
  assert.equal(fx.run(stale).response.code, 'DAILY_DELIVERY_COMPONENTS_MISMATCH');
  const current = fx.run({ action: 'status', run_id }).response.data;
  assert.notEqual(current.delivery_authorization_hash, original.delivery_authorization_hash);
  assert.deepEqual(current.delivery_targets.feishu_card, { type: 'user', id: 'ou_workflow_fixture', as: 'user' });

  const configPath = join(fx.home, 'config.toml');
  writeFileSync(configPath, readFileSync(configPath, 'utf8').replace('ou_workflow_fixture', 'ou_changed_target'));
  assert.equal(fx.run({ ...finish, approved_components: current.allowed_delivery,
    delivery_authorization_hash: current.delivery_authorization_hash }).response.code, 'DAILY_DELIVERY_AUTHORIZATION_CHANGED');
  assert.equal(fx.run({ action: 'status', run_id }).response.data.delivery_targets.feishu_card.id, 'ou_changed_target');
  assert.deepEqual(fx.calls(), []);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS n FROM workspace_operations WHERE kind='delivery'").get().n, 0);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS n FROM action_items").get().n, 0);
  assert.equal(existsSync(join(fx.data, 'daily-workflow', 'runs', run_id, 'manifest.json')), false);
});

function approvedFinish(fx, run_id) {
  const { allowed_delivery: approved_components, delivery_authorization_hash } = fx.run({ action: 'status', run_id }).response.data;
  return { action: 'finish', run_id, mode: 'configured_delivery', approved_components, delivery_authorization_hash };
}

test('authorization is explicit and a lost send receipt cannot cause a second provider call', (t) => {
  const fx = fixture(t, true);
  const run_id = fx.prepare({ recoverInput: true });
  const local = fx.run({ action: 'finish', run_id }).response;
  assert.equal(local.data.verification.scope, 'report');
  assert.deepEqual(fx.calls(), []);
  assert.equal(fx.run({ action: 'finish', run_id, mode: 'configured_delivery' }).response.code, 'DAILY_DELIVERY_APPROVAL_REQUIRED');
  fx.setMode('unknown');
  const finish = approvedFinish(fx, run_id);
  const first = fx.run(finish).response;
  assert.equal(first.data.state, 'reconcile');
  assert.equal(first.data.effects.feishu_card.status, 'unknown');
  assert.equal(first.side_effects.external_notification, true);
  const callsAfterSend = fx.calls();
  const report = fx.run({ action: 'finish', run_id, mode: 'report_only' });
  assert.deepEqual(report.response.data.verification, { scope: 'report', ok: true });
  assert.equal(report.status, 0);
  assert.equal(report.response.status, 'ready');
  assert.equal(report.response.data.state, 'reconcile');
  const reportPage = fx.run({ action: 'read', run_id, section: 'report' });
  assert.equal(reportPage.status, 0);
  assert.equal(reportPage.response.status, 'ready');
  assert.equal(reportPage.response.data.state, 'reconcile');
  assert.deepEqual(fx.calls(), callsAfterSend);
  assert.equal(fx.run({ action: 'status', run_id }).response.status, 'blocked');
  assert.equal(fx.run(finish).response.side_effects.external_notification, false);
  assert.equal(fx.calls().filter(args => args.includes('+messages-send')).length, 1);
});

test('a provider acceptance can be read back on the original run without another send', (t) => {
  const fx = fixture(t, true);
  const run_id = fx.prepare();
  const finish = approvedFinish(fx, run_id);
  fx.setMode('unverified');
  const first = fx.run(finish).response;
  assert.equal(first.data.state, 'reconcile', JSON.stringify(first));
  assert.equal(first.data.effects.feishu_card.status, 'sent_unverified');
  fx.db.prepare("UPDATE emails SET thread_updated_at='2026-08-27T09:00:00.000Z'").run();
  fx.setMode('confirmed');
  const second = fx.run(finish).response;
  assert.equal(second.data.state, 'finished');
  assert.equal(second.data.verification.ok, true, JSON.stringify(second));
  assert.equal(second.data.effects.feishu_card.status, 'confirmed');
  assert.equal(second.side_effects.remote_write, false);
  const callsAfterConfirmation = fx.calls();
  fx.db.prepare("UPDATE daily_reports SET delivery_status='failed',delivery_json=NULL,delivered_at=NULL WHERE run_id=?").run(run_id);
  const repair = fx.run({ action: 'reconcile', run_id }).response;
  assert.equal(repair.data.state, 'finished');
  assert.deepEqual(fx.calls(), callsAfterConfirmation);
  const projection = fx.db.prepare('SELECT delivery_status,delivery_json,delivered_at FROM daily_reports WHERE run_id=?').get(run_id);
  assert.equal(projection.delivery_status, 'delivered');
  assert.equal(JSON.parse(projection.delivery_json).feishu_card.status, 'confirmed');
  assert.equal(projection.delivered_at, fx.db.prepare('SELECT completed_at FROM pipeline_runs WHERE run_id=?').get(run_id).completed_at);
  const replay = fx.replaySubmit().response;
  assert.equal(replay.data.state, 'finished');
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.side_effects.remote_write, false);
  assert.equal(fx.calls().filter(args => args.includes('+messages-send')).length, 1);
  const resumed = fx.run({ action: 'begin' }).response.data;
  assert.equal(resumed.next_action, null);
  assert.deepEqual(resumed.report, second.data.report);
});

test('delivery readback exposes and retries a failed local report index write', t => {
  const fx = fixture(t, true);
  const run_id = fx.prepare();
  const finish = approvedFinish(fx, run_id);
  fx.setMode('unverified');
  assert.equal(fx.run(finish).response.data.effects.feishu_card.status, 'sent_unverified');
  fx.db.prepare('DELETE FROM daily_reports WHERE run_id=?').run(run_id);
  fx.db.exec(`CREATE TRIGGER fail_report_insert BEFORE INSERT ON daily_reports
    BEGIN SELECT RAISE(ABORT, 'synthetic report insert failure'); END`);
  fx.setMode('confirmed');
  const reconcile = { action: 'reconcile', run_id };
  const failed = fx.run(reconcile);
  assert.equal(failed.status, 1, JSON.stringify(failed.response));
  assert.equal(failed.response.code, 'DAILY_REPORT_SYNC_FAILED');
  assert.equal(failed.response.retryable, true);
  assert.equal(failed.response.data.state, 'finished');
  assert.equal(failed.response.data.verification.ok, true);
  assert.deepEqual(failed.response.data.next_action, { action: 'reconcile', args: { run_id } });
  assert.equal(fx.db.prepare('SELECT 1 FROM daily_reports WHERE run_id=?').get(run_id), undefined);
  const calls = fx.calls();
  assert.equal(calls.filter(args => args.includes('+messages-send')).length, 1);
  assert.equal(fx.run(reconcile).response.code, 'DAILY_REPORT_SYNC_FAILED');
  fx.db.exec('DROP TRIGGER fail_report_insert');
  const restored = fx.run(reconcile);
  assert.equal(restored.status, 0, JSON.stringify(restored.response));
  assert.equal(restored.response.data.verification.ok, true);
  assert.equal(fx.db.prepare('SELECT delivery_status FROM daily_reports WHERE run_id=?').get(run_id).delivery_status,
    'delivered');
  assert.deepEqual(fx.calls(), calls);
});

test('configured delivery reports a local index failure without resending on retry', t => {
  const fx = fixture(t, true);
  const run_id = fx.prepare();
  const finish = approvedFinish(fx, run_id);
  fx.db.exec(`CREATE TRIGGER fail_report_update BEFORE UPDATE ON daily_reports
    WHEN NEW.delivery_status='delivered'
    BEGIN SELECT RAISE(ABORT, 'synthetic report update failure'); END`);
  fx.setMode('confirmed');
  const failed = fx.run(finish);
  assert.equal(failed.status, 1, JSON.stringify(failed.response));
  assert.equal(failed.response.code, 'DAILY_REPORT_SYNC_FAILED');
  assert.equal(failed.response.data.state, 'finished');
  assert.equal(failed.response.data.verification.ok, true);
  assert.deepEqual(failed.response.data.next_action, { action: 'reconcile', args: { run_id } });
  const calls = fx.calls();
  assert.equal(calls.filter(args => args.includes('+messages-send')).length, 1);
  for (const action of ['status', 'begin']) {
    const current = fx.run({ action, run_id }).response.data;
    assert.equal(current.state, 'finished');
    assert.equal(current.verification.ok, true);
    assert.equal(current.report_sync_pending, true);
    assert.deepEqual(current.next_action, failed.response.data.next_action);
  }
  assert.equal(fx.run(finish).response.code, 'DAILY_REPORT_SYNC_FAILED');
  fx.db.exec('DROP TRIGGER fail_report_update');
  const restored = fx.run({ action: 'reconcile', run_id });
  assert.equal(restored.status, 0, JSON.stringify(restored.response));
  assert.equal(fx.db.prepare('SELECT delivery_status FROM daily_reports WHERE run_id=?').get(run_id).delivery_status, 'delivered');
  const settled = fx.run({ action: 'status', run_id }).response.data;
  assert.equal(settled.report_sync_pending, undefined);
  assert.equal(settled.next_action, null);
  assert.deepEqual(fx.calls(), calls);
});

test('a failed delivery verification can repair its local report index without rechecking the provider', t => {
  const fx = fixture(t, true);
  const run_id = fx.prepare();
  const finish = approvedFinish(fx, run_id);
  fx.db.exec(`
    CREATE TRIGGER omit_analysis_event AFTER INSERT ON pipeline_run_events
      WHEN NEW.event_name='deploy_completed' BEGIN
        DELETE FROM pipeline_run_events WHERE run_id=NEW.run_id AND event_name='analysis_completed';
      END;
    CREATE TRIGGER fail_report_update BEFORE UPDATE ON daily_reports
      WHEN NEW.delivery_status='failed' BEGIN SELECT RAISE(ABORT, 'synthetic report update failure'); END;
  `);
  fx.setMode('confirmed');
  const failure = fx.run(finish);
  assert.equal(failure.response.code, 'DAILY_REPORT_SYNC_FAILED', JSON.stringify(failure.response));
  assert.equal(failure.response.data.state, 'blocked');
  assert.equal(failure.response.data.verification.ok, false);
  const calls = fx.calls();
  assert.equal(calls.filter(args => args.includes('+messages-send')).length, 1);
  const current = fx.run({ action: 'status', run_id }).response.data;
  assert.equal(current.report_sync_pending, true);
  assert.deepEqual(current.next_action, { action: 'reconcile', args: { run_id } });
  assert.deepEqual(current.delivery_verification, failure.response.data.verification);
  fx.db.exec('DROP TRIGGER fail_report_update');
  const repaired = fx.run({ action: current.next_action.action, ...current.next_action.args });
  assert.equal(repaired.status, 2, JSON.stringify(repaired.response));
  assert.equal(repaired.response.code, 'DAILY_DEPLOY_VERIFICATION_FAILED');
  assert.deepEqual(repaired.response.data.delivery_verification, current.delivery_verification);
  assert.equal(repaired.response.data.next_action, null);
  assert.equal(fx.db.prepare('SELECT delivery_status FROM daily_reports WHERE run_id=?').get(run_id).delivery_status, 'failed');
  assert.deepEqual(fx.calls(), calls);
});

test('an earlier accepted card with legacy staged presentation can be read back across dates', (t) => {
  const fx = fixture(t, true);
  const run_id = fx.prepare();
  const finish = approvedFinish(fx, run_id);
  fx.setMode('unverified');
  assert.equal(fx.run(finish).response.data.effects.feishu_card.status, 'sent_unverified');
  const status = { action: 'status', run_id };
  const reportOnly = { action: 'finish', run_id, mode: 'report_only' };
  const readDelivery = () => fx.db.prepare(
    'SELECT delivery_status, delivery_json, delivered_at FROM daily_reports WHERE run_id = ?'
  ).get(run_id);
  const removeReportRow = () => fx.db.prepare('DELETE FROM daily_reports WHERE run_id = ?').run(run_id);
  const deliveryBeforeReport = readDelivery();
  assert.equal(deliveryBeforeReport.delivery_status, 'failed');
  const callsBeforeReport = fx.calls();
  assert.equal(onNextDate(fx, status).next_action.action, 'reconcile');
  const reportBeforeReadback = onNextDate(fx, reportOnly);
  assert.deepEqual(reportBeforeReadback.verification, { scope: 'report', ok: true });
  assert.equal(reportBeforeReadback.state, 'reconcile');
  assert.deepEqual(fx.calls(), callsBeforeReport);
  assert.deepEqual(readDelivery(), deliveryBeforeReport);
  // The published version could leave a sealed report and delivery receipt without this row.
  removeReportRow();
  assert.deepEqual(onNextDate(fx, reportOnly).report, reportBeforeReadback.report);
  assert.deepEqual(readDelivery(), deliveryBeforeReport);
  assert.deepEqual(fx.calls(), callsBeforeReport);

  const slot = JSON.parse(readFileSync(slotFile(fx), 'utf8'));
  assert.equal(slot.delivery.presentation_version, 2);
  assert.equal(slot.delivery.batch_seq, 1);
  delete slot.delivery.presentation_version;
  delete slot.delivery.batch_seq;
  delete slot.delivery.authorization;
  writeFileSync(slotFile(fx), JSON.stringify(slot));
  const folder = join(fx.data, 'daily-workflow', 'runs', run_id);
  const load = name => JSON.parse(readFileSync(join(folder, `${name}.json`), 'utf8'));
  const legacyCard = buildFeishuEnvelope({
    briefing: load('briefing'), analysis: load('analysis'), context: load('context'), evidence: load('evidence'),
  });
  writeFileSync(join(folder, 'feishu-card.json'), JSON.stringify(legacyCard));

  removeReportRow();
  fx.setMode('confirmed');
  const result = onNextDate(fx, finish);
  assert.equal(result.state, 'finished');
  assert.equal(result.effects.feishu_card.status, 'confirmed');
  const settled = onNextDate(fx, status);
  assert.equal(settled.verification.scope, 'delivery');
  assert.equal(settled.verification.ok, true);
  assert.equal(settled.next_action, null);
  const deliveryAfterReadback = readDelivery();
  assert.equal(deliveryAfterReadback.delivery_status, 'delivered');
  const callsAfterReadback = fx.calls();
  const reportAfterReadback = onNextDate(fx, reportOnly);
  assert.deepEqual(reportAfterReadback.verification, { scope: 'report', ok: true });
  assert.equal(reportAfterReadback.state, 'finished');
  assert.deepEqual(reportAfterReadback.report, reportBeforeReadback.report);
  assert.deepEqual(fx.calls(), callsAfterReadback);
  assert.deepEqual(readDelivery(), deliveryAfterReadback);
  removeReportRow();
  assert.deepEqual(onNextDate(fx, reportOnly).report, reportAfterReadback.report);
  const restoredDelivery = readDelivery();
  assert.equal(restoredDelivery.delivery_status, 'delivered');
  assert.equal(restoredDelivery.delivery_json, deliveryAfterReadback.delivery_json);
  assert.equal(restoredDelivery.delivered_at,
    fx.db.prepare('SELECT completed_at FROM pipeline_runs WHERE run_id = ?').get(run_id).completed_at);
  assert.deepEqual(fx.calls(), callsAfterReadback);
  assert.equal(fx.calls().filter(args => args.includes('+messages-send')).length, 1);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 1);
});

test('a rejected legacy run can seal a local report the next day before its cursor moves, with no first delivery', t => {
  const fx = fixture(t, true);
  const run_id = fx.prepare({ deferSubmit: true });
  const file = slotFile(fx);
  const slot = JSON.parse(readFileSync(file, 'utf8'));
  const issue = { path: '/analysis/shards', reason: 'ORDERED_SHARDS_REQUIRED' };
  const hash = createHash('sha256').update('synthetic legacy rejected analysis').digest('hex');
  Object.assign(slot, { state: 'blocked', reason_code: 'ANALYSIS_INPUT_REJECTED', validation_attempts: 2,
    last_rejection: { hash, data: { failure_stage: 'validate', business_write_started: false,
      retryable_repair: false, validation_issues: [issue], next_action: null } } });
  writeFileSync(file, JSON.stringify(slot));
  assert.equal(onNextDate(fx, { action: 'begin', run_id }).state, 'needs_analysis');
  const result = fx.replaySubmit(input => onNextDate(fx, input));
  assert.deepEqual(result.verification, { scope: 'report', ok: true });
  assert.deepEqual(result.allowed_delivery, []);
  assert.equal(result.report.report_date, slot.report_date);
  assert.deepEqual(result.cursor, slot.cursor);
  const attemptedFinish = { action: 'finish', run_id, mode: 'configured_delivery' };
  onNextDate(fx, attemptedFinish, 'DAILY_RUN_EXPIRED');
  assert.deepEqual(fx.calls(), []);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS n FROM workspace_operations WHERE kind='delivery'").get().n, 0);
  assert.equal(fx.db.prepare("SELECT last_run_id FROM pipeline_cursors WHERE pipeline='daily'").get().last_run_id, run_id);
});

test('an unsupported legacy rejection keeps the field diagnosis without enabling recovery', t => {
  const fx = fixture(t);
  const run_id = fx.prepare({ deferSubmit: true });
  const file = slotFile(fx);
  const slot = JSON.parse(readFileSync(file, 'utf8'));
  const issue = { path: '/analysis/actions/1/mail_index', reason: 'MAIL_NOT_IN_RUN' };
  Object.assign(slot, { state: 'blocked', reason_code: 'ANALYSIS_INPUT_REJECTED', validation_attempts: 2,
    last_rejection: { hash: createHash('sha256').update('legacy action input').digest('hex'),
      data: { failure_stage: 'validate', business_write_started: false, validation_issues: [issue] } } });
  writeFileSync(file, JSON.stringify(slot));
  const check = data => {
    assert.deepEqual(data.last_validation_issue, issue);
    assert.deepEqual(data.recovery, { reason_code: 'VALIDATION_RECOVERY_PROOF_UNAVAILABLE', next_action: null });
  };
  check(fx.run({ action: 'status', run_id }).response.data);
  check(onNextDate(fx, { action: 'status' }).unfinished_reports.find(run => run.run_id === run_id));
  assert.equal(fx.run({ action: 'begin', run_id }).response.code, 'DAILY_VALIDATION_RECOVERY_BLOCKED');
});

test('same-day readback confirms the accepted task before a separate finish may send the card', async (t) => {
  for (const legacyFinish of [false, true]) {
    await t.test(legacyFinish ? 'legacy configured finish' : 'advertised reconcile action', (child) => {
      const fx = fixture(child, true);
      fx.configure(true, { tasks: true, localActions: true });
      const run_id = fx.prepare({ addAction: true });
      const finish = approvedFinish(fx, run_id);
      fx.setMode('unverified');
      const first = fx.run(finish).response;
      assert.equal(first.data.effects.feishu_tasks.status, 'sent_unverified');
      assert.equal(first.data.effects.feishu_card.status, 'pending');

      const { action, args } = first.data.next_action;
      assert.equal(action, 'reconcile');
      const reconcile = { action, ...args };
      fx.setMode('confirmed');
      const readback = fx.run(legacyFinish ? finish : reconcile).response;
      assert.equal(readback.side_effects.remote_read, true);
      assert.equal(readback.side_effects.remote_write, false);
      assert.equal(readback.side_effects.external_notification, false);
      assert.equal(readback.data.state, legacyFinish ? 'reconcile' : 'finishing');
      assert.equal(readback.data.effects.feishu_tasks.status, 'confirmed');
      assert.equal(readback.data.effects.feishu_card.status, 'pending');
      assert.equal(fx.calls().filter(call => call.includes('+messages-send')).length, 0);

      if (legacyFinish) {
        assert.deepEqual(readback.data.next_action, { action: 'reconcile', args: { run_id } });
        for (let retry = 0; retry < 2; retry += 1) {
          const replay = fx.run(finish).response;
          assert.equal(replay.data.state, 'reconcile');
          assert.equal(replay.side_effects.remote_write, false);
          assert.equal(replay.side_effects.external_notification, false);
          assert.equal(replay.data.effects.feishu_card.status, 'pending');
        }
        assert.equal(fx.calls().filter(call => call.includes('+messages-send')).length, 0);
      }

      const repeated = fx.run(reconcile).response;
      assert.equal(repeated.data.state, 'finishing');
      assert.equal(repeated.side_effects.remote_write, false);
      assert.equal(repeated.data.effects.feishu_card.status, 'pending');
      assert.deepEqual(repeated.data.next_action, { action: 'finish', args: { run_id, mode: 'configured_delivery' } });
      assert.equal(fx.calls().filter(call => call.includes('+messages-send')).length, 0);

      const delivered = fx.run(finish).response;
      assert.equal(delivered.data.state, 'finished');
      assert.equal(delivered.data.verification.ok, true);
      assert.equal(fx.calls().filter(call => call.includes('create')).length, 1);
      assert.equal(fx.calls().filter(call => call.includes('+messages-send')).length, 1);
    });
  }
});

test('failed receipt persistence rolls back each local database effect and allows a safe finish retry', (t) => {
  for (const { action, query, field } of [
    { action: 'local_actions', query: 'SELECT COUNT(*) AS n FROM action_items', field: 'inserted' },
    { action: 'archive_mail', query: 'SELECT COUNT(*) AS n FROM emails WHERE archived_at IS NOT NULL', field: 'archived' },
  ]) {
    const fx = fixture(t);
    fx.configure(false, { localActions: true, archiveMail: true });
    const run_id = fx.prepare({ addAction: true });
    const finish = approvedFinish(fx, run_id);
    fx.db.exec(`
      CREATE TRIGGER fail_daily_receipt BEFORE UPDATE ON workspace_operations
      WHEN OLD.action = 'daily-workflow:${action}' AND NEW.status = 'succeeded'
      BEGIN SELECT RAISE(ABORT, 'synthetic receipt persistence failure'); END
    `);
    const failure = fx.run(finish);
    assert.notEqual(failure.status, 0);
    assert.equal(fx.db.prepare(query).get().n, 0, action);
    const receipt = fx.db.prepare(`
      SELECT status, attempt FROM workspace_operations WHERE action=?
    `).get(`daily-workflow:${action}`);
    assert.deepEqual({ ...receipt }, { status: 'pending', attempt: 0 });

    fx.db.exec('DROP TRIGGER fail_daily_receipt');
    const checked = fx.run({ action: 'reconcile', run_id }).response;
    assert.equal(checked.data.state, 'finishing', JSON.stringify(checked));
    assert.equal(checked.data.effects[action].status, 'pending');
    assert.equal(fx.db.prepare(query).get().n, 0, action);

    const retried = fx.run(finish).response;
    assert.equal(retried.data.state, 'finished', JSON.stringify(retried));
    assert.equal(retried.data.verification.ok, true);
    assert.equal(retried.data.effects[action][field], 1);
    assert.equal(fx.db.prepare(query).get().n, 1, action);
  }
});

test('an accepted Feishu task is verified even after the user closes its local task', (t) => {
  const fx = fixture(t, true);
  fx.configure(false, { tasks: true, localActions: true });
  const run_id = fx.prepare({ addAction: true });
  fx.setMode('unverified');
  const finish = approvedFinish(fx, run_id);
  const first = fx.run(finish).response.data;
  assert.equal(first.effects.feishu_tasks.status, 'sent_unverified', JSON.stringify(first));
  fx.db.prepare("UPDATE action_items SET status='done'").run();
  fx.setMode('confirmed');
  const second = fx.run(finish).response.data;
  assert.equal(second.effects.feishu_tasks.status, 'confirmed', JSON.stringify(second));
  assert.equal(second.verification.ok, true);
  assert.equal(fx.calls().filter(args => args.includes('create')).length, 1);
});

test('locally authorized tasks stay excluded when legacy task sync allows remote creation', (t) => {
  const fx = fixture(t, true);
  fx.configure(false, { localActions: true });
  const run_id = fx.prepare({ addAction: true });
  fx.setMode('confirmed');
  const finished = fx.run(approvedFinish(fx, run_id)).response.data;
  assert.equal(finished.effects.local_actions.inserted, 1, JSON.stringify(finished));
  assert.equal(finished.effects.feishu_tasks.status, 'skipped');
  const sync = new URL('../scripts/pipeline/sync-tasks.js', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(sync)], { env: fx.env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No pending action items with deadlines/);
  assert.equal(fx.calls().filter(args => args.includes('+create')).length, 0);
});

test('configured delivery writes only this run’s digest and archives only its fixed window', (t) => {
  const fx = fixture(t);
  const vault = join(fx.home, 'vault');
  mkdirSync(vault);
  writeFileSync(join(fx.home, 'config.toml'), [
    '[obsidian]', `vault_path = ${JSON.stringify(vault)}`, 'email_dir = "digests"', 'daily_notes_dir = "journal"',
    'daily_digest = true', '[daily-delivery]', 'obsidian = true', 'archive_mail = true', '',
  ].join('\n'));
  writeFileSync(join(fx.data, 'entity-updates.json'), 'outdated legacy handoff');
  const run_id = fx.prepare();
  insertInbound(fx.db, { subject: '游标之后的合成邮件' });
  const finished = fx.run(approvedFinish(fx, run_id));
  assert.equal(finished.status, 0, JSON.stringify(finished));
  assert.equal(finished.response.data.verification.ok, true);
  assert.equal(finished.response.data.effects.obsidian.status, 'confirmed');
  assert.equal(finished.response.data.effects.archive_mail.archived, 1);
  assert.equal(finished.response.data.effects.local_actions.status, 'skipped');
  assert.equal(finished.response.side_effects.remote_write, false);
  const digest = readdirSync(join(vault, 'digests')).find(name => name.startsWith(date.replaceAll('-', '')));
  assert.ok(digest);
  assert.match(readFileSync(join(vault, 'digests', digest), 'utf8'), /合成日报摘要/);
  assert.ok(readFileSync(join(vault, 'journal', `${date}.md`), 'utf8').includes(run_id));
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS count FROM emails WHERE archived_at IS NOT NULL').get().count, 1);
  assert.deepEqual(fx.calls(), []);
});

test('authorized local knowledge capture requires complete dedup and persists one sourced entry', (t) => {
  const fx = fixture(t);
  const account = 'daily-fixture@example.test';
  writeFileSync(join(fx.home, 'config.toml'), `[user]\nemail = "${account}"\n[daily-delivery]\nknowledge = true\narchive_mail = true\n`);
  writeFileSync(join(fx.data, 'knowledge-trust-policy.json'), JSON.stringify({ version: 1, account_namespace: account,
    channels: [{ channel_id: 'test_rules', enabled: true, scope: 'personal', knowledge_types: ['formal_rule'],
      source_match: { sender: 'rules@example.test' } }],
  }));
  const mail_index = insertInbound(fx.db, { subject: '合成发布制度', from_addr: 'rules@example.test',
    text_body: '项目发布制度持续执行，要求双人审核，直至正式替代。' });
  fx.db.prepare("UPDATE emails SET api_mid='test-rule-mid' WHERE id=?").run(mail_index);
  const { run_id } = fx.run({ action: 'begin' }).response.data;
  const proposal_id = 'proposal_rule';
  const skippedProposal = 'proposal_retention';
  const ref = `mail:${mail_index}`;
  const submitted = fx.run({ action: 'submit', run_id, analysis: {
    summary: '合成持续规则', actions: [], connections: [],
    messages: [{ mail_index, facts: ['长期实行双人审核'], interpretation: '正式制度', action_state: 'none',
      knowledge_assessment: { decision: 'candidate', reason: '发布规则持续生效' } }],
    knowledge_proposals: [{ proposal_id, claim: '项目发布执行双人审核', scope: 'personal', type: 'formal_rule',
      evidence_refs: [ref], validity: { expected_valid_days: null, valid_until: null, review_after: null,
        basis_refs: [ref], basis: '制度持续执行直至替代' }, reuse_reason: '用于确定后续发布审核流程' },
      { proposal_id: skippedProposal, claim: '双人审核制度持续至正式替代', scope: 'personal', type: 'formal_rule',
        evidence_refs: [ref], validity: { expected_valid_days: null, valid_until: null, review_after: null,
          basis_refs: [ref], basis: '制度持续执行直至替代' }, reuse_reason: '用于判断旧审核制度是否仍有效' }],
  } }).response;
  assert.deepEqual(submitted.data.knowledge_screening.map(item => item.eligible), [true, true], JSON.stringify(submitted));
  const earlyFinish = approvedFinish(fx, run_id);
  const unread = fx.run({ ...earlyFinish, knowledge_decisions: [{ proposal_id, decision: 'create' }] }).response;
  assert.equal(unread.code, 'DAILY_KNOWLEDGE_DECISIONS_REQUIRED');
  assert.deepEqual(unread.data.next_action, submitted.data.next_action);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM workspace_operations WHERE kind='delivery'").get().count, 0);
  const candidate = fx.run({ action: 'read', ...submitted.data.next_action.args }).response.data;
  assert.equal(candidate.dedup.complete, true, JSON.stringify(candidate));
  assert.deepEqual(candidate.dedup.items, []);
  assert.deepEqual(candidate.knowledge_decisions_required, [proposal_id, skippedProposal]);
  const secondCandidate = fx.run({ action: 'read', ...candidate.next_action.args }).response.data;
  assert.equal(secondCandidate.candidate.proposal_id, skippedProposal);
  const create = { proposal_id, decision: 'create' };
  const missingDecision = fx.run({ ...earlyFinish, knowledge_decisions: [create] }).response;
  assert.equal(missingDecision.code, 'DAILY_KNOWLEDGE_DECISIONS_REQUIRED');
  assert.deepEqual(missingDecision.data.next_action, secondCandidate.next_action);
  const knowledge_decisions = [create, { proposal_id: skippedProposal, decision: 'skip' }];
  const partial = fx.run({ ...earlyFinish, approved_components: ['knowledge'], knowledge_decisions }).response;
  assert.equal(partial.code, 'DAILY_DELIVERY_COMPONENTS_MISMATCH');
  assert.deepEqual(partial.data.allowed_delivery, ['archive_mail', 'knowledge']);
  const next = partial.data.next_action;
  const reportOnly = fx.run({ action: next.action, ...next.args }).response.data;
  assert.deepEqual(reportOnly.verification, { scope: 'report', ok: true });
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM workspace_operations WHERE kind='delivery'").get().count, 0);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM knowledge_entries").get().count, 0);
  const finish = { ...earlyFinish, approved_components: ['knowledge', 'archive_mail'], knowledge_decisions };
  const written = fx.run(finish).response.data;
  assert.equal(written.effects.knowledge.status, 'confirmed', JSON.stringify(written));
  assert.deepEqual(written.effects.knowledge.candidates, [
    { proposal_id, status: 'confirmed', outcome: 'created' },
    { proposal_id: skippedProposal, status: 'skipped' },
  ]);
  assert.equal(written.verification.ok, true);
  assert.equal(fx.run(finish).response.data.effects.knowledge.status, 'confirmed');
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS count FROM knowledge_entries').get().count, 1);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM workspace_resources WHERE kind='email'").get().count, 1);
});

test('concurrent begins and a restarted process use one reserved window', async (t) => {
  const fx = fixture(t);
  insertInbound(fx.db);
  const launch = () => new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [cli, ...command], { env: fx.env, stdio: ['pipe', 'pipe', 'inherit'] });
    let stdout = '';
    child.on('error', reject);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('close', () => resolveResult(JSON.parse(stdout)));
    child.stdin.end(JSON.stringify({ action: 'begin' }));
  });
  const outcomes = await Promise.all([launch(), launch()]);
  assert.ok(outcomes.every(result => result.status === 'ready'), JSON.stringify(outcomes));
  assert.equal(outcomes[0].data.run_id, outcomes[1].data.run_id);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 1);
});

test('reserves the same run after an interruption before or after cursor commit', (t) => {
  const fx = fixture(t);
  const run_id = `daily-wf-${date}-00000000-0000-4000-8000-000000000001`;
  mkdirSync(join(fx.data, 'daily-workflow', 'dates'), { recursive: true });
  writeFileSync(slotFile(fx), JSON.stringify({
    version: 1, run_id, report_date: date, state: 'starting', previews: {},
    account_hash: createHash('sha256').update('').digest('hex'),
  }));
  insertInbound(fx.db);
  const original = fx.run({ action: 'begin' });
  assert.equal(original.status, 0, JSON.stringify(original));
  assert.equal(original.response.data.run_id, run_id);
  const slot = JSON.parse(readFileSync(slotFile(fx), 'utf8'));
  writeFileSync(slotFile(fx), JSON.stringify({ ...slot, state: 'starting', previews: {} }));
  insertInbound(fx.db);
  const resumed = fx.run({ action: 'begin' });
  assert.equal(resumed.response.data.run_id, run_id);
  assert.equal(resumed.response.data.counts.total, 1);
  assert.deepEqual(resumed.response.data.cursor, original.response.data.cursor);
});

test('the legacy chain cannot take a window already reserved by the new workflow', (t) => {
  const fx = fixture(t);
  const run_id = fx.prepare();
  for (const command of ['daily', 'deploy']) {
    assert.equal(fx.run({}, [command, '--agent-json']).response.code, 'DAILY_WORKFLOW_OWNED');
  }
  assert.equal(fx.run({ action: 'status', run_id }).response.data.state, 'analysis_ready');
});

test('new daily points to the committed legacy handoff without allocating a window', (t) => {
  const fx = fixture(t);
  insertInbound(fx.db);
  const legacy = fx.run({}, ['daily', '--agent-json']).response;
  const blocked = fx.run({ action: 'begin' }).response;
  assert.equal(blocked.code, 'DAILY_EXISTING_RUN');
  const { command, input } = blocked.data.recovery;
  const readback = fx.run(input, [...command.split(' '), '--input', '-', '--agent-json']).response;
  assert.equal(readback.status, 'ready', JSON.stringify(readback));
  assert.equal(readback.data.run_id, legacy.data.run_id);
  assert.equal(readback.side_effects.local_write, false);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 1);
});

test('a legacy backfill cannot hide the earlier legacy ownership of today', (t) => {
  const fx = fixture(t);
  insertInbound(fx.db);
  const current = fx.run({}, ['daily', '--agent-json']).response;
  assert.match(current.data.run_id, new RegExp(`^daily-legacy-${date}-`), JSON.stringify(current));
  const earlier = new Date(Date.parse(`${date}T12:00:00+08:00`) - 86400000).toISOString().slice(0, 10);
  insertInbound(fx.db);
  const backfill = fx.run({}, ['daily', earlier, '--agent-json']).response;
  assert.match(backfill.data.run_id, new RegExp(`^daily-legacy-${earlier}-`), JSON.stringify(backfill));
  const blocked = fx.run({ action: 'begin' }).response;
  assert.equal(blocked.code, 'DAILY_EXISTING_RUN');
  assert.equal(blocked.data.run_id, current.data.run_id);
  assert.deepEqual(blocked.data.recovery, { command: 'pipeline analysis-read',
    input: { run_id: current.data.run_id, report_date: date, section: 'handoff' } });
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 2);
});

test('failed uncommitted staging leaves its messages available on the next date', (t) => {
  const fx = fixture(t);
  insertInbound(fx.db);
  const run_id = `daily-wf-${date}-00000000-0000-4000-8000-000000000001`;
  mkdirSync(join(fx.data, 'daily-workflow', 'dates'), { recursive: true });
  writeFileSync(slotFile(fx), JSON.stringify({ version: 1, report_date: date, run_id,
    account_hash: createHash('sha256').update('').digest('hex'), state: 'starting', previews: {} }));
  const folder = join(fx.data, 'daily-workflow', 'runs', run_id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'briefing.json'), '{');
  const blocked = fx.run({ action: 'begin' }).response.data;
  assert.equal(blocked.reason_code, 'SNAPSHOT_MISMATCH');
  assert.equal(fx.db.prepare('SELECT status FROM pipeline_runs WHERE run_id=?').get(run_id).status, 'failed');
  const next = onNextDate(fx, { action: 'begin' });
  assert.equal(next.state, 'needs_analysis');
  assert.equal(next.counts.total, 1);
});

test('recovery completes telemetry for a complete seal before side effects', (t) => {
  const fx = fixture(t, true);
  const run_id = fx.prepare();
  const slot = JSON.parse(readFileSync(slotFile(fx), 'utf8'));
  writeFileSync(slotFile(fx), JSON.stringify({ ...slot, state: 'needs_analysis', pending: true }));
  fx.db.prepare("DELETE FROM pipeline_run_events WHERE run_id=? AND event_name='analysis_completed'").run(run_id);
  assert.equal(fx.run({ action: 'begin' }).response.data.state, 'analysis_ready');
  assert.ok(fx.db.prepare("SELECT 1 FROM pipeline_run_events WHERE run_id=? AND event_name='analysis_completed'").get(run_id));
  fx.setMode('confirmed');
  assert.equal(fx.run(approvedFinish(fx, run_id)).response.data.verification.ok, true);
});

test('partial analysis and authorization revocation fail closed', (t) => {
  const fx = fixture(t, true);
  const run_id = fx.prepare();
  const finish = approvedFinish(fx, run_id);
  fx.setMode('unverified');
  assert.equal(fx.run(finish).response.data.state, 'reconcile');
  fx.configure(false);
  fx.setMode('confirmed');
  const stopped = fx.run(finish).response;
  assert.equal(stopped.data.reason_code, 'DAILY_DELIVERY_AUTHORIZATION_CHANGED');
  assert.equal(stopped.side_effects.remote_read, false);
  assert.equal(stopped.side_effects.remote_write, false);
  assert.deepEqual(stopped.data.next_action, { action: 'reconcile', args: { run_id } });
  const original = fx.run({ action: 'reconcile', run_id }).response;
  assert.equal(original.data.effects.feishu_card.status, 'confirmed');
  assert.equal(original.side_effects.remote_read, true);
  assert.equal(original.side_effects.remote_write, false);
  assert.equal(fx.calls().filter(args => args.includes('+messages-send')).length, 1);

  const other = fixture(t);
  const partialId = other.prepare();
  const slot = JSON.parse(readFileSync(slotFile(other), 'utf8'));
  writeFileSync(slotFile(other), JSON.stringify({ ...slot, state: 'needs_analysis', pending: true }));
  rmSync(join(other.data, 'daily-workflow', 'runs', partialId, 'evidence.json'));
  const refused = other.run({ action: 'begin' }).response;
  assert.equal(refused.data.run_id, partialId);
  assert.equal(refused.data.state, 'blocked');
  assert.equal(refused.data.reason_code, 'ANALYSIS_WRITE_INCOMPLETE');
});


test('daily authorization displays the configured delivery destinations without runtime configuration', t => {
  const fx = fixture(t, true);
  const path = join(fx.home, 'config.toml');
  writeFileSync(path, [
    '[user]', 'email = "daily-fixture@example.test"', 'feishu_open_id = "ou_workflow_fixture"',
    '[feishu]', 'as = "bot"', 'chat_id = "oc_workflow_fixture"', 'task_creation_enabled = true',
    '[obsidian]', 'vault_path = "~/合成知识库"', 'email_dir = "日报"', 'person_dir = "仅内部配置"', 'daily_notes_dir = "日记"', 'daily_digest = true',
    '[daily-delivery]', 'obsidian = true', 'local_actions = true', 'archive_mail = true',
    'feishu_card = true', 'feishu_tasks = true', 'knowledge = true', '',
  ].join('\n'));
  const run_id = fx.prepare();
  const submitted = fx.replaySubmit().response.data;
  const status = fx.run({ action: 'status', run_id }).response.data;
  assert.deepEqual(submitted.delivery_targets, status.delivery_targets);
  assert.equal(submitted.delivery_authorization_hash, status.delivery_authorization_hash);
  assert.deepEqual(submitted.delivery_targets, {
    obsidian: { vault: '~/合成知识库', digest_directory: '~/合成知识库/日报', daily_notes_directory: '~/合成知识库/日记' },
    local_actions: { scope: 'local' }, archive_mail: { scope: 'local' },
    feishu_card: { type: 'chat', id: 'oc_workflow_fixture', as: 'bot' },
    feishu_tasks: { type: 'user', id: 'ou_workflow_fixture', as: 'user' },
    knowledge: { scope: 'local' },
  });
  assert.ok(!JSON.stringify(submitted).includes('仅内部配置'));
  assert.deepEqual(fx.calls(), []);
});

test('historical starting status handles missing database file gracefully', (t) => {
  const fx = fixture(t);
  const run_id = `daily-wf-${date}-00000000-0000-4000-8000-000000000002`;
  mkdirSync(join(fx.data, 'daily-workflow', 'dates'), { recursive: true });
  writeFileSync(slotFile(fx), JSON.stringify({
    version: 1, run_id, report_date: date, state: 'starting', previews: {},
    account_hash: createHash('sha256').update('').digest('hex'),
  }));
  fx.db.close();
  rmSync(join(fx.data, 'zy-mail.db'), { force: true });
  const status = onNextDate(fx, { action: 'status', run_id });
  assert.equal(status.state, 'starting');
  assert.equal(status.reason_code, 'UNCOMMITTED_WINDOW_EXPIRED');
  assert.equal(status.next_action, null);
});

test('batch_seq > 1 seals exact batch sequence on first delivery and stays byte-identical on crash retry', (t) => {
  const fx = fixture(t, true);
  const vault = join(fx.home, 'vault');
  mkdirSync(vault);
  writeFileSync(join(fx.home, 'config.toml'), [
    '[user]', 'email = "daily-fixture@example.test"', 'feishu_open_id = "ou_workflow_fixture"',
    '[feishu]', 'task_creation_enabled = true',
    '[obsidian]', `vault_path = ${JSON.stringify(vault)}`, 'email_dir = "digests"', 'daily_notes_dir = "journal"',
    'daily_digest = true',
    '[daily-delivery]', 'feishu_card = true', 'obsidian = true', '',
  ].join('\n'));
  for (let i = 0; i < 41; i += 1) {
    insertInbound(fx.db, { subject: `批量合成邮件 ${i + 1}`, text_body: `合成正文 ${i + 1}` });
  }
  const analyze = (mails) => ({
    summary: '多批日报摘要',
    actions: [],
    connections: [],
    knowledge_proposals: [],
    messages: mails.map((mail) => ({
      mail_index: mail.mail_index,
      facts: [`事实 ${mail.mail_index}`],
      interpretation: `研判 ${mail.mail_index}`,
      action_state: 'none',
      knowledge_assessment: { decision: 'not_reusable', reason: '验收数据' },
    })),
  });
  const batch1 = fx.run({ action: 'begin', max_bytes: 65536 }).response.data;
  assert.equal(batch1.counts.total, 40);
  const submit1 = fx.run({ action: 'submit', run_id: batch1.run_id, analysis: analyze(batch1.mails) }).response.data;
  fx.setMode('confirmed');
  const finish1 = fx.run({
    action: 'finish', run_id: batch1.run_id, mode: 'configured_delivery',
    approved_components: submit1.allowed_delivery, delivery_authorization_hash: submit1.delivery_authorization_hash,
  });
  assert.equal(finish1.status, 0, JSON.stringify(finish1));

  const batch2 = fx.run({ action: 'begin', after_run_id: batch1.run_id, max_bytes: 65536 }).response.data;
  assert.equal(batch2.counts.total, 1);
  assert.equal(batch2.after_run_id, batch1.run_id);
  const submit2 = fx.run({ action: 'submit', run_id: batch2.run_id, analysis: analyze(batch2.mails) }).response.data;
  const finish2Input = {
    action: 'finish', run_id: batch2.run_id, mode: 'configured_delivery',
    approved_components: submit2.allowed_delivery, delivery_authorization_hash: submit2.delivery_authorization_hash,
  };

  // Crash/interruption after staging + unverified send seals batch_seq=2 & presentation_version=2
  fx.setMode('unverified');
  const interrupted = fx.run(finish2Input);
  assert.equal(interrupted.response.data.state, 'reconcile');
  const batch2SlotPath = join(fx.data, 'daily-workflow', 'dates', `${batch2.run_id.slice('daily-wf-'.length)}.json`);
  const sealedSlot = JSON.parse(readFileSync(batch2SlotPath, 'utf8'));
  assert.equal(sealedSlot.delivery.presentation_version, 2);
  assert.equal(sealedSlot.delivery.batch_seq, 2);

  const runDir = join(fx.data, 'daily-workflow', 'runs', batch2.run_id);
  const cardBytesBefore = readFileSync(join(runDir, 'feishu-card.json'));
  const cardBefore = JSON.parse(cardBytesBefore.toString('utf8'));
  assert.equal(cardBefore.card.header.subtitle.content, `${date} · 第 2 批 · 共 1 封`);
  const manifestBefore = JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifestBefore.files.markdown.length, 1);
  assert.match(manifestBefore.files.markdown[0], /--40-41\.md$/);
  const stagedMdBefore = readFileSync(join(fx.data, 'obsidian-archive', manifestBefore.files.markdown[0]));
  assert.match(stagedMdBefore.toString('utf8'), /^batch_seq: 2$/m);

  // Mutating DB batch_seq after sealing must not alter retry artifacts or sealed slot
  fx.db.prepare('UPDATE daily_reports SET batch_seq = 99 WHERE run_id = ?').run(batch2.run_id);
  fx.setMode('confirmed');
  const retried = fx.run(finish2Input);
  assert.equal(retried.status, 0, JSON.stringify(retried));
  assert.equal(retried.response.data.state, 'finished');
  assert.equal(JSON.parse(readFileSync(batch2SlotPath, 'utf8')).delivery.batch_seq, 2);
  assert.deepEqual(readFileSync(join(runDir, 'feishu-card.json')), cardBytesBefore);
  const archivedMd = readFileSync(join(vault, 'digests', manifestBefore.files.markdown[0]));
  assert.deepEqual(archivedMd, stagedMdBefore);
});

test('explicit reconcile without slot.delivery fails with DAILY_RUN_EXPIRED, and missing daily_reports row fails closed', (t) => {
  const fx = fixture(t, true);
  const run_id = fx.prepare();
  const expired = fx.run({ action: 'reconcile', run_id });
  assert.notEqual(expired.status, 0);
  assert.equal(expired.response.code, 'DAILY_RUN_EXPIRED');

  // With daily_reports table present but no row for run_id (and insert blocked), batch_seq lookup fails closed
  const finish = approvedFinish(fx, run_id);
  fx.db.prepare('DELETE FROM daily_reports WHERE run_id = ?').run(run_id);
  fx.db.exec(`CREATE TRIGGER fail_report_insert BEFORE INSERT ON daily_reports
    BEGIN SELECT RAISE(ABORT, 'synthetic report insert failure'); END`);
  const missingRow = fx.run(finish);
  assert.notEqual(missingRow.status, 0);
  assert.equal(missingRow.response.code, 'DAILY_ARTIFACT_CHECK_FAILED');
});
