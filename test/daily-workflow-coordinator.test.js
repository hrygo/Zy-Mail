import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';

// The suite must never touch a real ZYMAIL_HOME: isolate before importing src/.
const testRoot = mkdtempSync(join(tmpdir(), 'daily-coordinate-test-'));
Object.assign(process.env, { HOME: testRoot, ZYMAIL_HOME: testRoot, XDG_DATA_HOME: testRoot });
after(() => rmSync(testRoot, { recursive: true, force: true }));
const { cleanupFixture, createCliFixture, createFakeLarkCli, insertInbound } = await import('./helpers/cli-fixtures.js');
const {
  attachmentEligibility, normalizeDecision, packetDigest, preprocessPacket, SEMANTIC_PACKET_VERSION,
  validateEvidenceRequest,
} = await import('../src/services/daily-workflow-semantic.js');
const { createWriteService } = await import('../src/knowledge/write.js');
const { createLocalCliPrincipal } = await import('../src/knowledge/policy.js');

const cli = resolve(import.meta.dirname, '../bin/zy-mail.js');
const root = resolve(import.meta.dirname, '..');

function isolatedEval(env, source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: root, env, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function sourceUrl(relative) {
  return pathToFileURL(resolve(root, relative)).href;
}

function fixture(t, count = 0, text = '合成正文🧾'.repeat(200)) {
  const fx = createCliFixture();
  t.after(() => cleanupFixture(fx));
  const home = join(fx.home, 'test-home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, ZYMAIL_HOME: fx.home, XDG_DATA_HOME: home, NODE_ENV: 'test' };
  if (count > 0) fx.db.transaction(() => {
    const classify = fx.db.prepare("INSERT INTO classifications (email_id,level,classified_by) VALUES (?,'P1','rule')");
    for (let index = 0; index < count; index += 1) {
      const id = insertInbound(fx.db, {
        subject: `合成邮件 ${index + 1}`, text_body: text, date: '2026-08-27T08:00:00+08:00',
      });
      classify.run(id);
    }
  })();
  function run(args, input, expected = 0) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env, encoding: 'utf8', ...(input === undefined ? {} : { input }), timeout: 30_000,
    });
    const response = JSON.parse(result.stdout);
    assert.equal(result.status, expected, `${JSON.stringify(response)}\n${result.stderr}`);
    return { ...result, response };
  }
  function call(input, expected = 0, { remoteWrite = false } = {}) {
    const { response } = run(['daily-workflow', '--input', '-', '--agent-json'], JSON.stringify(input), expected);
    assert.equal(response.product, 'zy-mail');
    if (!remoteWrite) assert.equal(response.side_effects.remote_write, false);
    return response;
  }
  function pipeline(args, expected = 0) {
    return run(['pipeline', ...args, '--agent-json'], undefined, expected);
  }
  return { ...fx, env, call, pipeline, run };
}

async function runCliConcurrently(fx, count, input) {
  const started = Array.from({ length: count }, () => {
    const child = spawn(process.execPath, [cli, 'daily-workflow', '--input', '-', '--agent-json'], {
      cwd: root, env: fx.env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const spawned = new Promise((resolvePromise, rejectPromise) => {
      child.once('spawn', () => resolvePromise(child));
      child.once('error', rejectPromise);
    });
    const done = new Promise((resolvePromise, rejectPromise) => {
      child.once('error', rejectPromise);
      child.once('close', status => {
        try {
          resolvePromise({ status, response: JSON.parse(stdout), stderr });
        } catch (error) {
          rejectPromise(new Error(`CLI returned invalid JSON (status=${status}): ${stdout}\n${stderr}`, { cause: error }));
        }
      });
    });
    return { child, spawned, done };
  });
  await Promise.all(started.map(entry => entry.spawned));
  const payload = JSON.stringify(input);
  for (const entry of started) entry.child.stdin.end(payload);
  return Promise.all(started.map(entry => entry.done));
}

const coordinate = (fx, input, expected = 0) => fx.call({ action: 'coordinate', ...input }, expected);

function decisionFor(packet, extra = {}) {
  return {
    summary: '合成邮件日报',
    messages: packet.mails.map(mail => ({
      mail_index: mail.mail_index, facts: ['合成任务材料'], interpretation: '供对照验收',
      action_state: 'none', knowledge_assessment: { decision: 'not_reusable', reason: '仅为验收' },
    })),
    connections: [], actions: [], knowledge_proposals: [],
    ...(packet.analysis_plan?.required_shard_summaries
      ? { shards: Array.from({ length: packet.analysis_plan.required_shard_summaries }, (_, index) => ({ shard_index: index, summary: `分组摘要 ${index + 1}` })) }
      : {}),
    ...extra,
  };
}

function readPacket(fx, first) {
  const pages = [first];
  let page = first;
  while (page.next_action?.args?.operation === 'read') {
    page = coordinate(fx, { ...page.next_action.args }).data;
    pages.push(page);
  }
  return pages;
}

test('an empty day closes in one coordinated call and persists correlation_id for resume', (t) => {
  const fx = fixture(t);
  const first = coordinate(fx, { operation: 'start', correlation_id: 'dc_empty-0001', max_bytes: 32768 });
  assert.equal(first.data.step, 'empty');
  assert.equal(first.data.state, 'empty');
  assert.equal(first.data.next_action, null);
  assert.deepEqual(first.data.counts, { total: 0, p0: 0, p1: 0, p2: 0 });
  const resumed = coordinate(fx, { operation: 'resume', correlation_id: 'dc_empty-0001' }).data;
  assert.equal(resumed.step, 'empty');
  assert.equal(resumed.run_id, first.data.run_id);
  const again = coordinate(fx, { operation: 'start', correlation_id: 'dc_empty-0001' }).data;
  assert.equal(again.run_id, first.data.run_id);
  const otherCorrelation = coordinate(fx, { operation: 'start', correlation_id: 'dc_empty-0002' }).data;
  assert.equal(otherCorrelation.run_id, first.data.run_id);
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 1);
  const tight = coordinate(fx, {
    operation: 'resume', correlation_id: 'dc_empty-0001', max_bytes: 1024,
  });
  assert.equal(tight.code, 'DAILY_WORKFLOW_READY');
  assert.equal(tight.data.step, 'empty');
  assert.equal(tight.data.next_action, null);
  assert.ok(Buffer.byteLength(`${JSON.stringify(tight)}\n`) <= 1024);
});

test('start returns one bounded preprocessed packet, and one decision returns the sealed report', (t) => {
  const fx = fixture(t, 3);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_report-0001', max_bytes: 65536 }).data;
  assert.equal(start.step, 'analyze');
  assert.match(start.packet_id, /^dpkt_[a-f0-9]{32}$/);
  assert.equal(start.contract, 'daily-semantic-packet-v1');
  assert.deepEqual(start.mails.map(mail => mail.mail_index), [1, 2, 3]);
  assert.deepEqual(start.counts, { total: 3, p0: 0, p1: 3, p2: 0 });
  assert.deepEqual(start.template, { summary: '', messages: [], connections: [], actions: [], knowledge_proposals: [] });
  assert.equal(start.page.has_more, false);
  assert.deepEqual(start.next_action.args.packet_id, start.packet_id);
  assert.equal(start.next_action.args.operation, 'step');
  assert.equal(start.preprocessed.work_plan.strategy, 'single_pass');
  assert.deepEqual(start.preprocessed.triage.focus_mail_indexes, [1, 2, 3]);
  for (const mail of start.mails) {
    assert.equal(mail.evidence_ref, `mail:${mail.mail_index}`);
    assert.equal(mail.text_truncated, true);
    assert.equal(mail.text_chars, 200 * Array.from('合成正文🧾').length);
  }
  const decision = decisionFor(start);
  const first = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision }).data;
  assert.equal(first.step, 'finished');
  assert.equal(first.terminal_scope, 'report');
  assert.equal(first.report.counts.total, 3);
  assert.deepEqual(first.verification, { scope: 'report', ok: true });
  assert.equal(typeof first.presentation.markdown, 'string');
  assert.match(first.presentation.markdown, /合成邮件日报/);
  assert.match(first.presentation.markdown, /合成邮件 1/);
  // Exact same decision replays cleanly; a different decision fails with IDEMPOTENCY_CONFLICT.
  const replay = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision }).data;
  assert.equal(replay.replayed, true);
  assert.equal(replay.presentation.markdown, first.presentation.markdown);
  const conflict = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: { ...decision, summary: '被篡改的不同摘要' },
  }, 1);
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline='daily'").get().count, 1);
});

test('omitting routine knowledge_assessment defaults deterministically to not_reusable', (t) => {
  const fx = fixture(t, 2);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_defaultka-0001', max_bytes: 65536 }).data;
  const compactDecision = {
    summary: '省略常规知识评估的日报',
    messages: start.mails.map(mail => ({
      mail_index: mail.mail_index, facts: ['普通通知'], interpretation: '无需处理', action_state: 'none',
    })),
    connections: [], actions: [], knowledge_proposals: [],
  };
  const finished = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision: compactDecision,
  }).data;
  assert.equal(finished.step, 'finished');
  assert.equal(finished.report.counts.total, 2);
});

test('step rejects missing packet_id with structured input validation issues and resume next_action', (t) => {
  const fx = fixture(t, 1);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_reqpkt-0001', max_bytes: 65536 }).data;
  const missing = coordinate(fx, {
    operation: 'step', run_id: start.run_id, decision: decisionFor(start),
  }, 1);
  assert.equal(missing.code, 'INVALID_ARGUMENT');
  assert.equal(missing.data.failure_stage, 'input');
  assert.equal(missing.data.business_write_started, false);
  assert.deepEqual(missing.data.validation_issues.map(item => item.path), ['/packet_id']);
  assert.deepEqual(missing.data.next_action, {
    action: 'coordinate',
    args: { operation: 'resume', run_id: start.run_id },
  });
});

test('coordinate schema requires a safe budget and exclusive knowledge pagination cursors', (t) => {
  const fx = fixture(t, 1, '短正文');
  const lowBudget = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_schema-0001', max_bytes: 512,
  }, 1);
  assert.equal(lowBudget.data.failure_stage, 'input');
  assert.ok(lowBudget.data.validation_issues?.some(issue => issue.path === '/max_bytes'));

  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_schema-0002', max_bytes: 65536,
  }).data;
  const missingReview = coordinate(fx, {
    operation: 'read', run_id: start.run_id, knowledge_offset: 1, max_bytes: 32768,
  }, 1);
  assert.equal(missingReview.data.failure_stage, 'input');
  assert.ok(missingReview.data.validation_issues?.some(issue => issue.path === '/knowledge_snapshot_id'));
  const mixedCursors = coordinate(fx, {
    operation: 'read', run_id: start.run_id, knowledge_offset: 0,
    page_start: 0, max_bytes: 32768,
  }, 1);
  assert.equal(mixedCursors.data.failure_stage, 'input');
  assert.ok(mixedCursors.data.validation_issues?.some(issue => issue.path === '/page_start'));
});

test('coordinate schema failures still honor a valid max_bytes budget', (t) => {
  const fx = fixture(t, 0);
  const invalid = {
    action: 'coordinate', operation: 'step', max_bytes: 1024,
    run_id: 'daily-wf-2026-12-15-00000000-0000-4000-8000-000000000001',
    packet_id: `dpkt_${'0'.repeat(32)}`,
    decision: {
      summary: 42,
      messages: Array.from({ length: 12 }, (_, index) => ({
        mail_index: `invalid-${index}`, facts: 'not-an-array', interpretation: 'x', action_state: 'none',
      })),
      connections: [], actions: [], knowledge_proposals: [],
    },
  };
  const { stdout, response } = fx.run(
    ['daily-workflow', '--input', '-', '--agent-json'], JSON.stringify(invalid), 1,
  );
  assert.equal(response.data.failure_stage, 'input');
  assert.ok(Buffer.byteLength(stdout) <= 1024, `schema error envelope is ${Buffer.byteLength(stdout)} bytes`);
});

test('attachmentEligibility and local_parse inference match real Zy-Mail attachment states', () => {
  assert.deepEqual(attachmentEligibility({ availability: 'unread', read_mode: 'text' }),
    { report_readable: true, knowledge_eligible: 'unknown' });
  assert.deepEqual(attachmentEligibility({ availability: 'raw_only', read_mode: 'pdf' }),
    { report_readable: true, knowledge_eligible: 'no' });
  assert.deepEqual(attachmentEligibility({ availability: 'raw_only', read_mode: 'ocr_required' }),
    { report_readable: false, knowledge_eligible: 'no' });
  assert.deepEqual(attachmentEligibility({ availability: 'raw_only', read_mode: 'unsupported' }),
    { report_readable: false, knowledge_eligible: 'no' });
  assert.deepEqual(attachmentEligibility({ availability: 'not_cached', read_mode: 'pdf' }),
    { report_readable: false, knowledge_eligible: 'no' });

  const packet = {
    mails: [{
      mail_index: 1,
      attachments: [
        { attachment_id: 10, availability: 'raw_only', read_mode: 'pdf' },
        { attachment_id: 11, availability: 'unread', read_mode: 'text' },
      ],
    }],
  };
  const validated = validateEvidenceRequest({
    items: [
      { mail_index: 1, section: 'attachment', attachment_id: 10 },
      { mail_index: 1, section: 'attachment', attachment_id: 11 },
    ],
  }, { packet });
  assert.equal(validated[0].local_parse, true);
  assert.equal(validated[1].local_parse, undefined);
});

test('preprocessPacket normalizes date formats without false conflicts and retains non-ISO deadlines', () => {
  const result = preprocessPacket([
    { mail_index: 1, level: 'P1', subject: '季度合规材料', text: '正稿', deadlines: ['2026年9月20日', '9.25'] },
    { mail_index: 2, level: 'P1', subject: 'Re: 季度合规材料', text: '补充', deadlines: ['2026-09-20'] },
    { mail_index: 3, level: 'P1', subject: '预算评审', text: '初版', deadlines: ['2026/9/10'] },
    { mail_index: 4, level: 'P1', subject: '转发: 预算评审', text: '变更', deadlines: ['2026.9.18'] },
  ]);
  const sig1 = result.deadline_signals.find(s => s.mail_index === 1);
  const sig2 = result.deadline_signals.find(s => s.mail_index === 2);
  assert.deepEqual(sig1.dates, ['2026-09-20', '9.25']);
  assert.deepEqual(sig2.dates, ['2026-09-20']);
  const sig3 = result.deadline_signals.find(s => s.mail_index === 3);
  const sig4 = result.deadline_signals.find(s => s.mail_index === 4);
  assert.deepEqual(sig3.dates, ['2026-09-10']);
  assert.deepEqual(sig4.dates, ['2026-09-18']);
  assert.equal(sig3.conflict_candidate, true);
  assert.equal(sig4.conflict_candidate, true);
  assert.ok(result.work_plan.reduce_inputs.deadline_conflict_group_ids.includes(sig3.group_id));

  // Same normalized date across two mails in one group is NOT a conflict.
  const noConflict = preprocessPacket([
    { mail_index: 1, level: 'P1', subject: '同口径材料', text: 'a', deadlines: ['2026年9月20日'] },
    { mail_index: 2, level: 'P1', subject: 'Re: 同口径材料', text: 'b', deadlines: ['2026-09-20'] },
  ]);
  assert.equal(noConflict.deadline_signals[0].conflict_candidate, false);
  assert.equal(noConflict.deadline_signals[1].conflict_candidate, false);
  assert.deepEqual(noConflict.work_plan.reduce_inputs.deadline_conflict_group_ids, []);
});

test('preprocessPacket keeps unthreaded subject hints separate from server threads and promotes existing_tasks matches to focus', () => {
  const result = preprocessPacket([
    { mail_index: 1, level: 'P2', thread_id: 'thd_audit_01', subject: '年度审计材料提交', text: '初稿' },
    { mail_index: 2, level: 'P2', thread_id: 'thd_audit_01', subject: 'Re: 年度审计材料提交', text: '同线程补充' },
    { mail_index: 3, level: 'P2', thread_id: null, subject: 'Re: 年度审计材料提交', text: '缺线程回复一' },
    { mail_index: 4, level: 'P2', thread_id: null, subject: '年度审计材料提交', text: '缺线程回复二' },
    { mail_index: 5, level: 'P2', thread_id: null, subject: '普通周报通知', text: '知会' },
  ], { existingTasks: [{ action_id: 7, version: 1, mail_index: 5 }] });
  const thread = result.groups.find(group => group.kind === 'thread');
  const subjectCluster = result.groups.find(group => group.kind === 'subject_cluster');
  assert.deepEqual(thread.mail_indexes, [1, 2]);
  assert.deepEqual(subjectCluster.mail_indexes, [3, 4]);
  assert.ok(!thread.mail_indexes.includes(3), 'unthreaded mails must never be bridged into a server thread');
  assert.ok(result.triage.focus_mail_indexes.includes(5), 'P2 mail linked to existing_tasks should be promoted to focus');
  assert.ok(!result.triage.routine_mail_indexes.includes(5));
});

test('packetDigest changes when attachment availability transitions and normalizeDecision fails fast on bad shards', () => {
  const basePacket = {
    run_id: 'daily-wf-2026-08-27-00000000-0000-4000-8000-000000000001',
    report_date: '2026-08-27',
    cursor: { start_exclusive: 0, end_inclusive: 1, committed: true },
    counts: { total: 1, p0: 0, p1: 1, p2: 0 },
    analysis_plan: { state: 'sharded', required_shards: 2, required_shard_summaries: 2, required_body_reads: 2, max_evidence_receipts: 64 },
    template: { summary: '', messages: [], connections: [], actions: [], knowledge_proposals: [] },
    mails: [{
      mail_index: 1, level: 'P1', preview_end: 800, text_chars: 2000,
      attachments: [{ attachment_id: 5, availability: 'not_cached', read_mode: 'pdf' }],
    }],
  };
  const updatedPacket = {
    ...basePacket,
    mails: [{
      ...basePacket.mails[0],
      attachments: [{ attachment_id: 5, availability: 'raw_only', read_mode: 'pdf' }],
    }],
  };
  assert.notEqual(packetDigest(basePacket), packetDigest(updatedPacket));
  assert.notEqual(
    packetDigest({ ...basePacket, preprocessed: { groups: [] } }),
    packetDigest({ ...basePacket, preprocessed: { groups: [{ kind: 'thread', mail_indexes: [1, 2] }] } }),
  );

  assert.throws(
    () => normalizeDecision({
      summary: '摘要',
      messages: [{ mail_index: 1, facts: ['f'], interpretation: 'i', action_state: 'none' }],
      connections: [], actions: [], knowledge_proposals: [],
      shards: [{ shard_index: 1, summary: '错序' }, { shard_index: 0, summary: '错序' }],
    }, { packet: basePacket }),
    (error) => error.code === 'DAILY_SEMANTIC_INPUT_INVALID'
      && error.details.validation_issues[0].path === '/decision/shards'
      && error.details.validation_issues[0].reason === 'ORDERED_SHARDS_REQUIRED'
      && error.details.validation_issues[0].rule === 'SHARD_SUMMARY_ORDER_MISMATCH',
  );
});

test('a resume after a lost first response returns the same packet identity', (t) => {
  const fx = fixture(t, 2);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_resume-0001', max_bytes: 65536 }).data;
  const resumed = coordinate(fx, { operation: 'resume', run_id: start.run_id }).data;
  assert.equal(resumed.packet_id, start.packet_id);
  assert.deepEqual(resumed.mails, start.mails);
  const byCorrelation = coordinate(fx, { operation: 'resume', correlation_id: 'dc_resume-0001' }).data;
  assert.equal(byCorrelation.run_id, start.run_id);
  assert.equal(byCorrelation.packet_id, start.packet_id);
  const secondStart = coordinate(fx, { operation: 'start', correlation_id: 'dc_resume-0002', max_bytes: 65536 }).data;
  assert.equal(secondStart.run_id, start.run_id);
  assert.equal(secondStart.correlation_id, 'dc_resume-0001');
  for (const correlationId of ['dc_resume-0001', 'dc_resume-0002']) {
    const alias = coordinate(fx, { operation: 'resume', correlation_id: correlationId }).data;
    assert.equal(alias.run_id, start.run_id);
    assert.equal(alias.packet_id, start.packet_id);
  }
  const slot = JSON.parse(readFileSync(join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`), 'utf8'));
  assert.equal(slot.coordination.correlation_id, 'dc_resume-0001');
  assert.deepEqual(slot.coordination.correlation_ids, ['dc_resume-0002']);
  assert.equal(slot.coordination.packet_id, start.packet_id);
});

test('correlation aliases keep the newest IDs when the bounded list is full', (t) => {
  const fx = fixture(t, 1);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_alias-0000', max_bytes: 65536 }).data;
  for (let index = 1; index <= 16; index += 1) {
    const correlationId = `dc_alias-${String(index).padStart(4, '0')}`;
    const response = coordinate(fx, { operation: 'start', correlation_id: correlationId, max_bytes: 65536 }).data;
    assert.equal(response.run_id, start.run_id);
  }
  const newest = coordinate(fx, { operation: 'resume', correlation_id: 'dc_alias-0016' }).data;
  assert.equal(newest.run_id, start.run_id);
  const primary = coordinate(fx, { operation: 'resume', correlation_id: 'dc_alias-0000' }).data;
  assert.equal(primary.run_id, start.run_id);
  const slot = JSON.parse(readFileSync(join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`), 'utf8'));
  assert.equal(slot.coordination.correlation_ids.length, 15);
  assert.equal(slot.coordination.correlation_ids.at(-1), 'dc_alias-0016');
});

test('run creation and correlation binding persist inside the same workflow gate', (t) => {
  const fx = fixture(t);
  const dailyWorkflow = sourceUrl('src/services/daily-workflow.js');
  isolatedEval(fx.env, [
    `const { runDailyWorkflow } = await import(${JSON.stringify(dailyWorkflow)});`,
    'const measure = data => Buffer.byteLength(`${JSON.stringify(data)}\\n`);',
    "await runDailyWorkflow({ action: 'begin', max_bytes: 65536 }, {",
    "  correlationId: 'dc_atomic-0001', measure, now: new Date('2026-08-27T10:00:00+08:00'),",
    '});',
  ].join('\n'));
  const slot = JSON.parse(readFileSync(
    join(fx.data, 'daily-workflow', 'dates', '2026-08-27.json'), 'utf8',
  ));
  assert.equal(slot.state, 'empty');
  assert.equal(slot.coordination?.correlation_id, 'dc_atomic-0001');
});

test('backlog batch reservation binds its new correlation inside the same workflow gate', (t) => {
  const fx = fixture(t, 41, '短正文');
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_atomicparent-0001', max_bytes: 65536,
  }).data;
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  const finished = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor({ ...pages.at(-1), mails }), max_bytes: 65536,
  }).data;
  assert.equal(finished.remaining_inbound, 1);
  const parentPath = join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`);
  assert.equal(JSON.parse(readFileSync(parentPath, 'utf8')).next_batch_run_id, undefined);

  const dailyWorkflow = sourceUrl('src/services/daily-workflow.js');
  const when = `${start.report_date}T12:00:00+08:00`;
  isolatedEval(fx.env, [
    `const { runDailyWorkflow } = await import(${JSON.stringify(dailyWorkflow)});`,
    'const measure = data => Buffer.byteLength(`${JSON.stringify(data)}\\n`);',
    `await runDailyWorkflow({ action: 'begin', after_run_id: ${JSON.stringify(start.run_id)}, max_bytes: 65536 }, {`,
    `  correlationId: 'dc_atomicchild-0001', measure, now: new Date(${JSON.stringify(when)}),`,
    '});',
  ].join('\n'));

  const parent = JSON.parse(readFileSync(parentPath, 'utf8'));
  assert.ok(parent.next_batch_run_id);
  assert.notEqual(parent.next_batch_run_id, parent.run_id);
  const childPath = join(
    fx.data, 'daily-workflow', 'dates', `${parent.next_batch_run_id.slice('daily-wf-'.length)}.json`,
  );
  const child = JSON.parse(readFileSync(childPath, 'utf8'));
  assert.equal(child.run_id, parent.next_batch_run_id);
  assert.equal(child.after_run_id, parent.run_id);
  assert.equal(child.coordination?.correlation_id, 'dc_atomicchild-0001');
});

test('retrying a correlated backlog start returns the same child instead of a conflict', (t) => {
  const fx = fixture(t, 41, '短正文');
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_childretry-parent-0001', max_bytes: 65536,
  }).data;
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  const finished = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor({ ...pages.at(-1), mails }), max_bytes: 65536,
  }).data;
  assert.equal(finished.remaining_inbound, 1);

  const childRequest = {
    ...finished.next_action.args,
    correlation_id: 'dc_childretry-0001',
    max_bytes: 65536,
  };
  const first = coordinate(fx, childRequest).data;
  const retry = coordinate(fx, childRequest).data;
  assert.equal(retry.run_id, first.run_id);
  assert.equal(retry.packet_id, first.packet_id);
  assert.equal(retry.correlation_id, 'dc_childretry-0001');
  assert.notEqual(retry.run_id, start.run_id);
});

test('step and read reject another run correlation_id without changing either binding', (t) => {
  const fx = fixture(t, 41, '短正文');
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_scope-0001', max_bytes: 65536,
  }).data;
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  const finished = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor({ ...pages.at(-1), mails }), max_bytes: 65536,
  }).data;
  assert.equal(finished.remaining_inbound, 1);
  const child = coordinate(fx, {
    ...finished.next_action.args, correlation_id: 'dc_scope-0002', max_bytes: 65536,
  }).data;
  assert.equal(child.state, 'needs_analysis');
  assert.notEqual(child.run_id, start.run_id);

  const cache = join(fx.data, 'daily-workflow', 'runs', child.run_id, 'coordinate-packet.json');
  rmSync(cache, { force: true });
  const rebuilt = coordinate(fx, {
    operation: 'read', run_id: child.run_id, packet_id: child.packet_id, page_start: 0, max_bytes: 65536,
  }).data;
  assert.equal(rebuilt.packet_id, child.packet_id);
  assert.equal(rebuilt.correlation_id, 'dc_scope-0002');

  const primaryPath = join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`);
  const batchPath = join(fx.data, 'daily-workflow', 'dates', `${child.run_id.slice('daily-wf-'.length)}.json`);
  const beforePrimary = JSON.parse(readFileSync(primaryPath, 'utf8'));
  const beforeBatch = JSON.parse(readFileSync(batchPath, 'utf8'));
  rmSync(cache, { force: true });
  const foreignRead = coordinate(fx, {
    operation: 'read', run_id: child.run_id, packet_id: child.packet_id, page_start: 0,
    correlation_id: 'dc_scope-0001', max_bytes: 65536,
  }, 1);
  assert.equal(foreignRead.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(foreignRead.data.reason_code, 'CORRELATION_ID_CONFLICT');
  const foreignStep = coordinate(fx, {
    operation: 'step', run_id: child.run_id, packet_id: child.packet_id,
    correlation_id: 'dc_scope-0001', max_bytes: 65536,
    evidence_request: { items: [{ mail_index: 41, section: 'body' }] },
  }, 1);
  assert.equal(foreignStep.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(foreignStep.data.reason_code, 'CORRELATION_ID_CONFLICT');

  const afterPrimary = JSON.parse(readFileSync(primaryPath, 'utf8'));
  const afterBatch = JSON.parse(readFileSync(batchPath, 'utf8'));
  assert.deepEqual(afterPrimary.coordination, beforePrimary.coordination);
  assert.deepEqual(afterBatch.coordination, beforeBatch.coordination);
  assert.equal(afterPrimary.coordination.correlation_id, 'dc_scope-0001');
  assert.equal(afterBatch.coordination.correlation_id, 'dc_scope-0002');
  assert.equal(coordinate(fx, {
    operation: 'resume', correlation_id: 'dc_scope-0001', max_bytes: 65536,
  }).data.run_id, start.run_id);
  assert.equal(coordinate(fx, {
    operation: 'resume', correlation_id: 'dc_scope-0002', max_bytes: 65536,
  }).data.run_id, child.run_id);
});

test('a stale packet id is replaced instead of sealing a decision it never read', (t) => {
  const fx = fixture(t, 2);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_stale-0001', max_bytes: 65536 }).data;
  const stale = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: `dpkt_${'0'.repeat(32)}`,
    decision: decisionFor(start) }).data;
  assert.equal(stale.step, 'analyze');
  assert.equal(stale.packet_changed, true);
  assert.equal(stale.reason_code, 'PACKET_CHANGED');
  assert.equal(stale.packet_id, start.packet_id);
  assert.equal(stale.next_action.args.operation, 'step');
  const status = fx.call({ action: 'status', run_id: start.run_id }).data;
  assert.equal(status.state, 'needs_analysis');
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor(start) }).data;
  assert.equal(finished.step, 'finished');
});

test('cached packets from older preprocessing rules are rebuilt instead of reusing thread groups', (t) => {
  const fx = fixture(t, 2, '短正文');
  const mailIds = fx.db.prepare('SELECT id FROM emails ORDER BY id').all().map(row => row.id);
  fx.db.prepare("UPDATE emails SET subject = '项目进度同步' WHERE id IN (?, ?)").run(mailIds[0], mailIds[1]);
  fx.db.prepare("UPDATE emails SET thread_id = 'srv-thread-1' WHERE id = ?").run(mailIds[0]);

  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_cacheversion-0001', max_bytes: 65536,
  }).data;
  assert.deepEqual(start.preprocessed.groups, []);

  const packetPath = join(fx.data, 'daily-workflow', 'runs', start.run_id, 'coordinate-packet.json');
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`);
  const legacy = JSON.parse(readFileSync(packetPath, 'utf8'));
  legacy.preprocessed.groups = [{
    group_id: 'grp_1',
    kind: 'thread',
    subject_key: '项目进度同步',
    mail_indexes: start.mails.map(mail => mail.mail_index),
    replied_by_me: false,
    has_deadline: false,
  }];
  writeFileSync(packetPath, `${JSON.stringify(legacy, null, 2)}\n`);
  const slot = JSON.parse(readFileSync(slotPath, 'utf8'));
  delete slot.coordination.packet_version;
  writeFileSync(slotPath, `${JSON.stringify(slot, null, 2)}\n`);

  const rebuilt = coordinate(fx, {
    operation: 'read', run_id: start.run_id, packet_id: start.packet_id, page_start: 0, max_bytes: 65536,
  }).data;
  assert.equal(rebuilt.packet_id, start.packet_id);
  assert.deepEqual(rebuilt.preprocessed.groups, []);
  assert.equal(
    JSON.parse(readFileSync(slotPath, 'utf8')).coordination.packet_version,
    SEMANTIC_PACKET_VERSION,
  );
});

test('a long window pages one cached packet and keeps the same identity across pages', (t) => {
  const fx = fixture(t, 12);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_paging-0001', max_bytes: 8192 }).data;
  assert.equal(start.step, 'analyze');
  assert.equal(start.page.has_more, true);
  assert.equal(start.page.page_start, 0);
  assert.deepEqual(start.template, { summary: '', messages: [], connections: [], actions: [], knowledge_proposals: [] });
  const pages = readPacket(fx, start);
  assert.ok(pages.length > 1, `expected more than one page, got ${pages.length}`);
  assert.ok(pages[0].preprocessed, 'page 0 carries preprocessed summary');
  assert.equal(pages[1].preprocessed, undefined, 'subsequent pages omit preprocessed to save bytes');
  const mails = pages.flatMap(page => page.mails);
  assert.deepEqual(mails.map(mail => mail.mail_index), Array.from({ length: 12 }, (_, index) => index + 1));
  for (const page of pages) assert.equal(page.packet_id, start.packet_id);
  const last = pages.at(-1);
  assert.equal(last.page.has_more, false);
  assert.ok(last.template);
  assert.equal(last.next_action.args.operation, 'step');
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor({ ...last, mails }) }).data;
  assert.equal(finished.step, 'finished');
  assert.equal(finished.report.counts.total, 12);
});

test('tight max_bytes on page 0 degrades optional preprocessed metadata gracefully instead of failing', (t) => {
  const fx = fixture(t, 40, '长正文材料，含期限与交付要求。'.repeat(120));
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_tightpage0-0001', max_bytes: 6144 }).data;
  assert.equal(start.step, 'analyze');
  assert.equal(start.page.page_start, 0);
  assert.ok(start.mails.length >= 1, 'page 0 must still deliver at least one mail slot under tight max_bytes');
  assert.equal(start.page.has_more, true);
});

test('a full existing-task set pages within max_bytes without dropping tasks', (t) => {
  const fx = fixture(t, 1, '短正文');
  const { id: emailId } = fx.db.prepare('SELECT id FROM emails').get();
  const insert = fx.db.prepare('INSERT INTO action_items (id,email_id,description,status,deadline,version) VALUES (?,?,?,?,?,?)');
  for (let index = 1; index <= 60; index += 1)
    insert.run(index, emailId, `待办${index}：${'长'.repeat(630)}`, 'pending', '2026-08-27', index);

  let envelope = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_taskbudget-0001', max_bytes: 65536,
  });
  assert.ok(Buffer.byteLength(`${JSON.stringify(envelope)}\n`) <= 65536);
  let page = envelope.data;
  const pages = [page];
  while (page.next_action?.args?.operation === 'read') {
    envelope = coordinate(fx, { ...page.next_action.args });
    assert.ok(Buffer.byteLength(`${JSON.stringify(envelope)}\n`) <= 65536);
    page = envelope.data;
    pages.push(page);
  }
  const tasks = pages.flatMap(current => current.existing_tasks ?? []);
  assert.deepEqual(tasks.map(task => task.action_id), Array.from({ length: 60 }, (_, index) => index + 1));
  assert.deepEqual(pages.flatMap(current => current.mails.map(mail => mail.mail_index)), [1]);
  assert.ok(pages.length > 1, 'a task set larger than the packet budget must span pages');
  assert.ok(pages.every(current => current.packet_id === pages[0].packet_id));
  assert.equal(pages.at(-1).page.has_more, false);
  assert.equal(pages.at(-1).task_context.next_action, null);

  const finished = coordinate(fx, {
    operation: 'step', run_id: pages[0].run_id, packet_id: pages[0].packet_id,
    decision: decisionFor({ ...pages.at(-1), mails: pages.flatMap(current => current.mails) }),
    max_bytes: 65536,
  }).data;
  assert.equal(finished.step, 'finished');
});

test('evidence requests read beyond the preview, respect tight max_bytes with long reason, and stay inside the run', (t) => {
  const fx = fixture(t, 1, '期限在正文末尾：2026-09-30 提交部门材料。'.repeat(200));
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_evidence-0001', max_bytes: 65536 }).data;
  const [mail] = start.mails;
  const longReason = '正文末尾的期限和责任条款可能改变风险等级与待办归属判断。'.repeat(8);
  const read = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, max_bytes: 4096,
    evidence_request: { items: [{ mail_index: mail.mail_index, section: 'body', offset: mail.preview_end,
      max_chars: 2000, reason: longReason }] } });
  assert.ok(Buffer.byteLength(JSON.stringify(read)) <= 4096, 'evidence response must respect caller max_bytes even with long reason');
  assert.equal(read.data.step, 'analyze');
  assert.equal(read.data.evidence_rounds_used, 1);
  assert.equal(read.data.evidence_rounds_left, 1);
  assert.equal(read.data.evidence.length, 1);
  const [item] = read.data.evidence;
  assert.equal(item.mail_index, mail.mail_index);
  assert.equal(item.section, 'body');
  assert.equal(item.offset, mail.preview_end);
  assert.match(item.text, /2026-09-30/);
  assert.equal(item.truncated, true);
  const unknown = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    evidence_request: { items: [{ mail_index: 99, section: 'body' }] } }, 1);
  assert.deepEqual(unknown.data.validation_issues.map(({ path, reason }) => ({ path, reason })),
    [{ path: '/evidence_request/items/0/mail_index', reason: 'MAIL_NOT_IN_RUN' }]);
  assert.equal(unknown.data.next_action.args.operation, 'step');
  assert.equal(unknown.data.failure_stage, 'validate');
  assert.equal(unknown.data.business_write_started, false);
  const second = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    evidence_request: { items: [{ mail_index: mail.mail_index, section: 'body', offset: 0, max_chars: 100 }] } }).data;
  assert.equal(second.evidence_rounds_left, 0);
  const exhausted = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    evidence_request: { items: [{ mail_index: mail.mail_index, section: 'body', offset: 0 }] } }, 1).data;
  assert.equal(exhausted.validation_issues[0].reason, 'EVIDENCE_ROUNDS_EXHAUSTED');
  assert.equal(exhausted.validation_issues[0].max_rounds, 2);
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor(start) }).data;
  assert.equal(finished.step, 'finished');
});

test('evidence budget errors do not become unavailable evidence or consume an evidence round', (t) => {
  const fx = fixture(t, 1, '期限在正文末尾：2026-09-30 提交部门材料。'.repeat(200));
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_evidencebudget-0001', max_bytes: 65536,
  }).data;
  const [mail] = start.mails;
  const sessionPath = join(fx.data, 'evidence', `${start.run_id}.json`);
  const failed = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, max_bytes: 1024,
    evidence_request: { items: [{
      mail_index: mail.mail_index, section: 'body', offset: mail.preview_end,
      max_chars: 2000, reason: '检查'.repeat(300),
    }] },
  }, 1);
  assert.equal(failed.code, 'OUTPUT_BUDGET_TOO_SMALL');
  assert.ok(Buffer.byteLength(`${JSON.stringify(failed)}\n`) <= 1024);
  assert.equal(failed.data.next_action?.args?.operation, 'step');
  assert.ok(failed.data.next_action?.args?.max_bytes > 1024);
  const slot = JSON.parse(readFileSync(
    join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`), 'utf8',
  ));
  assert.equal(slot.coordination?.evidence_rounds ?? 0, 0);
  assert.equal(existsSync(sessionPath), false,
    'a budget failure must not persist signed receipts for evidence withheld from the caller');
});

test('concurrent evidence requests cannot exceed the two-round budget', async (t) => {
  const fx = fixture(t, 1, '期限在正文末尾：2026-09-30 提交部门材料。'.repeat(200));
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_evidenceconcurrent-0001', max_bytes: 65536,
  }).data;
  const [mail] = start.mails;
  const firstRequest = {
    action: 'coordinate',
    operation: 'step',
    run_id: start.run_id,
    packet_id: start.packet_id,
    max_bytes: 65536,
    evidence_request: { items: [{
      mail_index: mail.mail_index, section: 'body', offset: mail.preview_end,
      max_chars: 100, reason: '核对正文',
    }] },
  };
  const first = coordinate(fx, firstRequest);
  assert.equal(first.data.evidence_rounds_used, 1);
  assert.equal(first.data.evidence_rounds_left, 1);

  const secondRequest = {
    ...firstRequest,
    evidence_request: { items: [{
      mail_index: mail.mail_index, section: 'body', offset: mail.preview_end + 100,
      max_chars: 100, reason: '核对后续正文',
    }] },
  };
  const results = await runCliConcurrently(fx, 4, secondRequest);
  const succeeded = results.filter(result => result.status === 0);
  const exhausted = results.filter(result => result.status !== 0);
  assert.equal(succeeded.length, 1, JSON.stringify(results.map(result => result.response.code)));
  assert.equal(exhausted.length, 3);
  for (const result of exhausted)
    assert.equal(result.response.data.validation_issues?.[0]?.reason, 'EVIDENCE_ROUNDS_EXHAUSTED');

  const slot = JSON.parse(readFileSync(
    join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`), 'utf8',
  ));
  assert.equal(slot.coordination?.evidence_rounds, 2);
  const session = JSON.parse(readFileSync(join(fx.data, 'evidence', `${start.run_id}.json`), 'utf8'));
  assert.equal(Object.keys(session.receipts).length, 2);
});

test('evidence responses stay inside the exact budget when partial changes from true to false', (t) => {
  const reason = '检查精确预算边界'.repeat(120).slice(0, 600);
  const first = fixture(t, 1, '短正文证据，用于精确预算边界。');
  const start = coordinate(first, {
    operation: 'start', correlation_id: 'dc_exactbudget-0001', max_bytes: 65536,
  }).data;
  const fullRequest = {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, max_bytes: 65536,
    evidence_request: { items: [{
      mail_index: start.mails[0].mail_index, section: 'body', offset: 0, max_chars: 100, reason,
    }] },
  };
  const full = coordinate(first, fullRequest);
  assert.equal(full.data.partial, false);
  const exactBytes = Buffer.byteLength(`${JSON.stringify(full)}\n`);
  assert.ok(exactBytes - 1 >= 1024, 'the boundary budget must be a valid coordinate budget');

  const second = fixture(t, 1, '短正文证据，用于精确预算边界。');
  const retryStart = coordinate(second, {
    operation: 'start', correlation_id: 'dc_exactbudget-0002', max_bytes: 65536,
  }).data;
  const boundary = coordinate(second, {
    ...fullRequest, run_id: retryStart.run_id, packet_id: retryStart.packet_id,
    evidence_request: { items: [{
      mail_index: retryStart.mails[0].mail_index, section: 'body', offset: 0, max_chars: 100, reason,
    }] },
    max_bytes: exactBytes - 1,
  });
  assert.equal(boundary.data.partial, true);
  assert.ok(Buffer.byteLength(`${JSON.stringify(boundary)}\n`) <= exactBytes - 1);
});

test('a finished run resumes as a terminal report and never re-reads its pages', (t) => {
  const fx = fixture(t, 2);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_terminal-0001', max_bytes: 65536 }).data;
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor(start) }).data;
  assert.equal(finished.step, 'finished');
  const resumed = coordinate(fx, { operation: 'resume', correlation_id: 'dc_terminal-0001' }).data;
  assert.equal(resumed.step, 'finished');
  assert.equal(resumed.run_id, start.run_id);
  assert.equal(resumed.mails, undefined);
  assert.equal(resumed.presentation.markdown, finished.presentation.markdown);
  const pageRead = coordinate(fx, { operation: 'read', run_id: start.run_id, packet_id: start.packet_id, page_start: 0 }).data;
  assert.equal(pageRead.step, 'finished');
  assert.equal(pageRead.mails, undefined);
});

test('a decision that drops or repeats a slot is refused without sealing the run', (t) => {
  const fx = fixture(t, 2);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_coverage-0001', max_bytes: 65536 }).data;
  const decision = decisionFor(start);
  const dropped = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: { ...decision, messages: decision.messages.slice(0, 1) } }, 1).data;
  assert.equal(dropped.failure_stage, 'validate');
  assert.equal(dropped.business_write_started, false);
  assert.deepEqual(dropped.validation_issues.map(({ path, reason, expected_count, actual_count, mail_offset }) =>
    ({ path, reason, expected_count, actual_count, mail_offset })),
  [{ path: '/decision/messages', reason: 'ORDERED_COVERAGE_REQUIRED', expected_count: 2, actual_count: 1, mail_offset: 1 }]);
  assert.equal(dropped.next_action.args.operation, 'step');
  const repeated = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: { ...decision, messages: [decision.messages[0], decision.messages[0]] } }, 1).data;
  assert.equal(repeated.validation_issues[0].reason, 'ORDERED_COVERAGE_REQUIRED');
  assert.equal(repeated.validation_issues[0].mail_offset, 1);
  assert.equal(fx.call({ action: 'status', run_id: start.run_id }).data.state, 'needs_analysis');
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision }).data;
  assert.equal(finished.step, 'finished');
  assert.equal(finished.report.counts.total, 2);
});

test('an action item outside this run is refused before any seal', (t) => {
  const fx = fixture(t, 1);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_action-0001', max_bytes: 65536 }).data;
  const [mail] = start.mails;
  const decision = decisionFor(start, { actions: [{
    mail_index: 99, description: '提交材料', disposition: 'create', deadline: '2026-09-30',
    evidence_refs: [`mail:${mail.mail_index}`], responsibility: { kind: 'perform', evidence_refs: [`mail:${mail.mail_index}`] },
    outcome: '已提交',
  }] });
  const refused = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision }, 1).data;
  assert.deepEqual(refused.validation_issues.map(({ path, reason }) => ({ path, reason })),
    [{ path: '/decision/actions/0/mail_index', reason: 'MAIL_NOT_IN_RUN' }]);
  assert.equal(fx.call({ action: 'status', run_id: start.run_id }).data.state, 'needs_analysis');
});

test('programmatic preprocessing clusters threads, flags deadline conflicts, and builds a map-reduce work plan', (t) => {
  const fx = fixture(t, 0);
  fx.db.transaction(() => {
    const classify = fx.db.prepare('INSERT INTO classifications (email_id,level,classified_by) VALUES (?,?,\'rule\')');
    for (let i = 1; i <= 15; i += 1) {
      const isCluster = i === 1 || i === 2;
      const id = insertInbound(fx.db, {
        subject: isCluster ? (i === 1 ? '年度审计材料提交' : 'Re: 年度审计材料提交') : `常规通知 ${i}`,
        text_body: i === 1 ? '请于 2026-09-20 前提交初稿。' : i === 2 ? '口径更新：请于 2026-09-25 前提交终稿。' : '一般知会，无需回复。',
        date: '2026-08-27T08:00:00+08:00',
      });
      classify.run(id, isCluster ? 'P1' : 'P2');
    }
  })();
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_preproc-0001', max_bytes: 65536 }).data;
  const { triage, groups, work_plan: workPlan } = start.preprocessed;
  assert.ok(triage.focus_mail_indexes.includes(1) && triage.focus_mail_indexes.includes(2));
  assert.ok(triage.routine_mail_indexes.length >= 10);
  const auditGroup = groups.find(group => group.mail_indexes.includes(1) && group.mail_indexes.includes(2));
  assert.ok(auditGroup, 'normalized Re: subject should cluster mails 1 and 2 together');
  assert.equal(workPlan.strategy, 'map_reduce');
  assert.ok(workPlan.batch_count >= 2);
  const allPlanned = workPlan.batches.flatMap(batch => batch.mail_indexes).sort((a, b) => a - b);
  assert.deepEqual(allPlanned, Array.from({ length: 15 }, (_, idx) => idx + 1));
  const batchWith1 = workPlan.batches.find(batch => batch.mail_indexes.includes(1));
  assert.ok(batchWith1.mail_indexes.includes(2), 'same cluster stays together in one map batch');
});

test('a 25-mail window finishes through one packet and one decision', (t) => {
  const fx = fixture(t, 25, '合成任务材料，含期限与交付要求。'.repeat(80));
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_window25-0001', max_bytes: 32768 }).data;
  assert.equal(start.preprocessed.work_plan.strategy, 'map_reduce');
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  assert.equal(mails.length, 25);
  assert.deepEqual(mails.map(mail => mail.mail_index), Array.from({ length: 25 }, (_, index) => index + 1));
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor({ ...pages.at(-1), mails }) }).data;
  assert.equal(finished.step, 'finished');
  assert.deepEqual(finished.report.counts, { total: 25, p0: 0, p1: 25, p2: 0 });
  assert.equal(finished.presentation.markdown.includes('合成邮件 25'), true);
});

test('a full 40-mail window pages without losing a slot and finishes once', (t) => {
  const fx = fixture(t, 40, '长正文材料，含期限与交付要求。'.repeat(120));
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_window40-0001', max_bytes: 32768 }).data;
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  assert.equal(mails.length, 40);
  assert.deepEqual(mails.map(mail => mail.mail_index), Array.from({ length: 40 }, (_, index) => index + 1));
  assert.equal(new Set(mails.map(mail => mail.mail_index)).size, 40);
  assert.ok(pages.length > 1, `expected a paged packet, got ${pages.length} page(s)`);
  // A sharded long-body window needs mandatory body parts. The program batches
  // them, so the host loops over a few evidence rounds instead of forty reads.
  const decision = decisionFor({ ...pages.at(-1), mails });
  let response = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision }).data;
  let batches = 0; let reads = 0;
  while (Array.isArray(response.evidence)) {
    assert.equal(response.step, 'analyze');
    assert.ok(response.evidence.length > 0 && response.evidence.length <= 12, `batch size ${response.evidence.length}`);
    assert.ok(response.evidence.every(item => item.section === 'body' && item.text.length > 0));
    assert.equal(response.next_action.args.operation, 'step');
    batches += 1; reads += response.evidence.length;
    assert.equal(fx.call({ action: 'status', run_id: start.run_id }).data.state, 'needs_analysis');
    response = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision }).data;
  }
  assert.ok(batches > 1, `expected a few evidence batches, got ${batches}`);
  assert.ok(reads > 12, `expected the mandatory parts to exceed one batch, read ${reads}`);
  assert.equal(response.step, 'finished');
  assert.equal(response.terminal_scope, 'report');
  if (response.report) assert.equal(response.report.counts.total, 40);
  else {
    assert.equal(response.presentation_omitted, true);
    assert.ok(Array.isArray(response.report_records) && response.report_records.length > 0);
  }
});

test('mandatory shard reads under a tight max_bytes budget resume mid-chunk tails without falling back to legacy single-read', (t) => {
  const fx = fixture(t, 40, '长正文材料，含期限与交付要求。'.repeat(120));
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_tightshard-0001', max_bytes: 65536 }).data;
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  const decision = decisionFor({ ...pages.at(-1), mails });
  // Use a tight 4096-byte budget on step so individual mandatory chunks get truncated mid-part.
  let response = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, max_bytes: 4096, decision }).data;
  let sawMidChunkContinuation = false;
  let guard = 0;
  while (Array.isArray(response.evidence) && guard < 120) {
    guard += 1;
    assert.equal(response.evidence_required, undefined, 'must not fall back to legacy single-read evidence_required');
    if (response.evidence.some(item => item.truncated === true && Number.isSafeInteger(item.next_offset))) {
      sawMidChunkContinuation = true;
    }
    response = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, max_bytes: 4096, decision }).data;
  }
  assert.equal(sawMidChunkContinuation, true, 'expected tight max_bytes to trigger mid-chunk tail continuation');
  assert.equal(response.step, 'finished');
  assert.equal(response.terminal_scope, 'report');
  if (response.report) assert.equal(response.report.counts.total, 40);
  else {
    assert.equal(response.presentation_omitted, true);
    assert.ok(Array.isArray(response.report_records) && response.report_records.length > 0);
  }
});

test('mandatory shard budget errors continue with coordinate step instead of legacy read', (t) => {
  const fx = fixture(t, 40, '长正文材料，含期限与交付要求。'.repeat(120));
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_mandatorybudget-0001', max_bytes: 65536,
  }).data;
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  const failed = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, max_bytes: 1400,
    decision: decisionFor({ ...pages.at(-1), mails }),
  }, 1);
  assert.equal(failed.code, 'OUTPUT_BUDGET_TOO_SMALL');
  assert.equal(failed.data.next_action?.action, 'coordinate');
  assert.equal(failed.data.next_action?.args?.operation, 'step');
  assert.ok(failed.data.next_action?.args?.max_bytes > 1400);
  assert.ok(Buffer.byteLength(`${JSON.stringify(failed)}\n`) <= 1400);
  const slot = JSON.parse(readFileSync(
    join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`), 'utf8',
  ));
  assert.equal(slot.coordination?.required_cursor ?? 0, 0);
  assert.equal(slot.coordination?.required_offset ?? null, null);
});

test('a P0 decision keeps its level on the trusted step path', (t) => {
  const fx = fixture(t, 1, '请于 2026-09-30 前提交材料。');
  fx.db.prepare("UPDATE classifications SET level='P0' WHERE email_id=1").run();
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_p0level-0001', max_bytes: 65536 }).data;
  assert.equal(start.counts.p0, 1);
  const decision = decisionFor(start, { actions: [{
    mail_index: 1, description: '提交材料', disposition: 'create', deadline: '2026-09-30',
    evidence_refs: ['mail:1'], responsibility: { kind: 'perform', evidence_refs: ['mail:1'] },
    outcome: '材料已提交',
    deadline_sources: [{ date: '2026-09-30', role: 'self_review', ref_id: 'mail:1', applies_to: '提交材料' }],
  }] });
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision }).data;
  assert.equal(finished.step, 'finished');
  assert.equal(finished.report.actions[0].priority, 'high');
  assert.equal(finished.presentation.markdown.includes('⏫ 提交材料'), true);
});

test('local finish preserves delivery authorization hints across initial step, replay, and resume and enables configured delivery', (t) => {
  const fx = fixture(t, 2);
  writeFileSync(join(fx.home, 'config.toml'), '[daily-delivery]\narchive_mail = true\n');
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_delivhint-0001', max_bytes: 65536 }).data;
  const decision = decisionFor(start);
  const first = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision }).data;
  assert.equal(first.step, 'finished');
  assert.equal(typeof first.analysis_hash, 'string');
  assert.deepEqual(first.allowed_delivery, ['archive_mail']);
  assert.deepEqual(first.delivery_targets, { archive_mail: { scope: 'local' } });
  assert.equal(typeof first.delivery_authorization_hash, 'string');
  assert.ok(first.delivery_authorization_hash.length > 0);

  const replay = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision }).data;
  assert.equal(replay.replayed, true);
  assert.equal(replay.delivery_authorization_hash, first.delivery_authorization_hash);
  assert.deepEqual(replay.allowed_delivery, first.allowed_delivery);

  const resumed = coordinate(fx, { operation: 'resume', run_id: start.run_id }).data;
  assert.equal(resumed.step, 'finished');
  assert.equal(resumed.delivery_authorization_hash, first.delivery_authorization_hash);

  const deliveredEnvelope = coordinate(fx, {
    operation: 'resume',
    run_id: start.run_id,
    approved_components: first.allowed_delivery,
    delivery_authorization_hash: first.delivery_authorization_hash,
    max_bytes: 4096,
  });
  assert.ok(Buffer.byteLength(`${JSON.stringify(deliveredEnvelope)}\n`) <= 4096);
  const delivered = deliveredEnvelope.data;
  assert.equal(delivered.step, 'finished');
  assert.equal(delivered.verification.ok, true);
  assert.equal(delivered.effects.archive_mail.archived, 2);
  const terminalEnvelope = coordinate(fx, { operation: 'resume', run_id: start.run_id, max_bytes: 3072 });
  assert.ok(Buffer.byteLength(`${JSON.stringify(terminalEnvelope)}\n`) <= 3072);
  assert.equal(terminalEnvelope.data.step, 'finished');
  assert.equal(typeof terminalEnvelope.data.presentation.markdown, 'string');
  assert.equal(terminalEnvelope.data.report, undefined);
  assert.equal(terminalEnvelope.data.effects.archive_mail.archived, 2);
  const verified = fx.pipeline(['verify', '--run-id', start.run_id, '--require-deploy']);
  assert.equal(verified.response.code, 'PIPELINE_VERIFICATION_READY');
  assert.equal(verified.response.data.ok, true, JSON.stringify(verified.response.data.checks));
});

test('resume mid-way through tight-budget mandatory shard reads preserves required_cursor and required_offset', (t) => {
  const fx = fixture(t, 40, '长正文材料，含期限与交付要求。'.repeat(120));
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_resumeshard-0001', max_bytes: 65536 }).data;
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  const decision = decisionFor({ ...pages.at(-1), mails });
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`);

  let savedCursor = 0;
  let savedOffset = null;
  for (let i = 0; i < 10; i += 1) {
    coordinate(fx, {
      operation: 'step', run_id: start.run_id, packet_id: start.packet_id, max_bytes: 4096, decision,
    });
    const slot = JSON.parse(readFileSync(slotPath, 'utf8'));
    if (Number.isSafeInteger(slot.coordination.required_offset)) {
      savedCursor = slot.coordination.required_cursor;
      savedOffset = slot.coordination.required_offset;
      break;
    }
  }
  assert.ok(Number.isSafeInteger(savedOffset), 'expected tight max_bytes to persist a mid-chunk required_offset');

  const resumed = coordinate(fx, { operation: 'resume', run_id: start.run_id, max_bytes: 65536 }).data;
  assert.equal(resumed.step, 'analyze');
  assert.equal(resumed.packet_id, start.packet_id);
  const slotAfterResume = JSON.parse(readFileSync(slotPath, 'utf8'));
  assert.equal(slotAfterResume.coordination.required_cursor, savedCursor);
  assert.equal(slotAfterResume.coordination.required_offset, savedOffset);

  const nextBatch = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, max_bytes: 4096, decision,
  }).data;
  assert.equal(nextBatch.step, 'analyze');
  assert.equal(nextBatch.evidence[0].offset, savedOffset);
});

test('packetChangedResponse enforces caller max_bytes including packet_changed metadata', (t) => {
  const fx = fixture(t, 12);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_stalebudget-0001', max_bytes: 65536 }).data;
  const stale = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: `dpkt_${'0'.repeat(32)}`,
    max_bytes: 6144, decision: decisionFor(start),
  });
  assert.equal(stale.data.packet_changed, true);
  assert.equal(stale.data.reason_code, 'PACKET_CHANGED');
  assert.ok(Buffer.byteLength(`${JSON.stringify(stale)}\n`) <= 6144,
    'packetChangedResponse envelope must stay within caller max_bytes');
});

test('coordinated handoff collects task pages past the inline five and closes the continuation', (t) => {
  const fx = fixture(t, 1, '短正文');
  const { id: emailId } = fx.db.prepare('SELECT id FROM emails').get();
  const insert = fx.db.prepare('INSERT INTO action_items (id,email_id,description,status,deadline,version) VALUES (?,?,?,?,?,?)');
  for (let index = 1; index <= 8; index += 1)
    insert.run(index, emailId, `合成待办 ${index}`, 'pending', '2026-12-11', index);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_tasks-0001', max_bytes: 65536 }).data;
  assert.equal(start.step, 'analyze');
  assert.deepEqual(start.existing_tasks.map(task => task.action_id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(start.task_context.total, 8);
  assert.equal(start.task_context.next_action, null);
  assert.equal(start.preprocessed.work_plan.reduce_inputs.existing_tasks_count, 8);
});

test('terminal responses honor max_bytes, prefer presentation, and fall back to a bounded structured report', (t) => {
  const fx = fixture(t, 8, '短正文');
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_budget-0001', max_bytes: 65536 }).data;
  const decision = decisionFor(start, {
    messages: start.mails.map(mail => ({
      mail_index: mail.mail_index,
      facts: ['合成事实'.repeat(6)],
      interpretation: '用于核对终端输出预算优先级',
      action_state: 'none',
      knowledge_assessment: { decision: 'not_reusable', reason: '预算验收' },
    })),
  });
  const full = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision, max_bytes: 65536 }).data;
  assert.ok(full.presentation.markdown.length > 0);
  assert.ok(full.report);

  const keepPresentation = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision, max_bytes: 4096 });
  assert.ok(Buffer.byteLength(`${JSON.stringify(keepPresentation)}\n`) <= 4096);
  assert.equal(keepPresentation.data.step, 'finished');
  assert.equal(typeof keepPresentation.data.presentation.markdown, 'string');
  assert.equal(keepPresentation.data.report, undefined);
  assert.equal(keepPresentation.data.presentation_omitted, undefined);

  const omitPresentation = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision, max_bytes: 2048 });
  assert.ok(Buffer.byteLength(`${JSON.stringify(omitPresentation)}\n`) <= 2048);
  assert.equal(omitPresentation.data.step, 'finished');
  assert.equal(omitPresentation.data.presentation, undefined);
  assert.equal(omitPresentation.data.presentation_omitted, true);
  assert.ok(omitPresentation.data.report || omitPresentation.data.report_records);
  assert.ok(omitPresentation.data.report_next_action?.action === 'read');

  const tight = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision, max_bytes: 1536 });
  assert.ok(Buffer.byteLength(`${JSON.stringify(tight)}\n`) <= 1536);
  assert.equal(tight.data.step, 'finished');
  assert.equal(tight.data.presentation, undefined);
  assert.equal(tight.data.presentation_omitted, true);
  assert.equal(tight.data.report_next_action?.action, 'read');
  assert.equal(tight.data.report_next_action?.args?.run_id, start.run_id);
  if (!tight.data.report && !tight.data.report_records) {
    assert.equal(tight.data.report_next_action.args.offset, 0);
    assert.ok(tight.data.report_next_action.args.max_bytes > 1536,
      'an omitted presentation without report data must expose a larger retry budget');
  }

  const readWithPresentation = coordinate(fx, { operation: 'read', run_id: start.run_id,
    packet_id: start.packet_id, page_start: 0, max_bytes: 4096 });
  assert.ok(Buffer.byteLength(`${JSON.stringify(readWithPresentation)}\n`) <= 4096);
  assert.equal(readWithPresentation.data.step, 'finished');
  assert.equal(typeof readWithPresentation.data.presentation.markdown, 'string');
  assert.equal(readWithPresentation.data.report, undefined);
  assert.deepEqual(readWithPresentation.data.verification, { scope: 'report', ok: true });

  const readOmitted = coordinate(fx, { operation: 'read', run_id: start.run_id,
    packet_id: start.packet_id, page_start: 0, max_bytes: 2048 });
  assert.ok(Buffer.byteLength(`${JSON.stringify(readOmitted)}\n`) <= 2048);
  assert.equal(readOmitted.data.presentation, undefined);
  assert.equal(readOmitted.data.presentation_omitted, true);
  assert.ok(readOmitted.data.report || readOmitted.data.report_records);
  assert.equal(readOmitted.data.report_next_action?.action, 'read');
});

test('a sealed read fails closed when the display evidence can no longer be verified', (t) => {
  const fx = fixture(t, 1, '短正文');
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_presentfail-0001', max_bytes: 65536 }).data;
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor(start), max_bytes: 65536 }).data;
  assert.equal(finished.step, 'finished');
  writeFileSync(join(fx.data, 'daily-workflow', 'runs', start.run_id, 'evidence.json'), '{"broken":', 'utf8');
  const read = coordinate(fx, { operation: 'read', run_id: start.run_id, packet_id: start.packet_id,
    page_start: 0, max_bytes: 65536 }, 1);
  assert.equal(read.code, 'DAILY_REPORT_MISMATCH');
  assert.equal(read.data.reason_code, 'PRESENTATION_UNAVAILABLE');
  assert.equal(read.data.next_action, undefined);
  const resumed = coordinate(fx, {
    operation: 'resume', run_id: start.run_id, max_bytes: 65536,
  }, 1);
  assert.notEqual(resumed.code, 'COMMAND_OUTCOME_UNKNOWN');
  assert.equal(resumed.data.next_action, undefined);
});

test('configured delivery preserves reconcile continuation across finish, resume, and sealed reads', (t) => {
  const fx = fixture(t, 1, '短正文');
  const fake = createFakeLarkCli(fx.home, `
    const args = process.argv.slice(2);
    if (args.includes('+messages-send')) {
      process.stdout.write(JSON.stringify({ ok: true, data: { message_id: 'om_coord_fixture' } }));
    } else if (args.includes('auth') && args.includes('status')) {
      process.stdout.write(JSON.stringify({ identities: { user: { openId: 'ou_coord_fixture' } } }));
    } else {
      process.exit(1);
    }
  `);
  fx.env.PATH = `${fake.fakeBin}${delimiter}${fx.env.PATH}`;
  writeFileSync(join(fx.home, 'config.toml'), [
    '[user]', 'email = "daily-fixture@example.test"', 'feishu_open_id = "ou_coord_fixture"',
    '[feishu]', 'task_creation_enabled = true', '[daily-delivery]', 'feishu_card = true', '',
  ].join('\n'));
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_reconcile-0001', max_bytes: 65536 }).data;
  const local = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor(start) }).data;
  assert.deepEqual(local.allowed_delivery, ['feishu_card']);
  const reconcile = fx.call({ action: 'coordinate', operation: 'resume', run_id: start.run_id,
    correlation_id: 'dc_reconcile-0001',
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash }, 0, { remoteWrite: true }).data;
  assert.equal(reconcile.step, 'reconcile');
  assert.deepEqual(reconcile.next_action, { action: 'reconcile', args: { run_id: start.run_id } });
  const resumed = coordinate(fx, { operation: 'resume', run_id: start.run_id }).data;
  assert.equal(resumed.step, 'reconcile');
  assert.deepEqual(resumed.next_action, { action: 'reconcile', args: { run_id: start.run_id } });
  const read = coordinate(fx, { operation: 'read', run_id: start.run_id, packet_id: start.packet_id, page_start: 0 }).data;
  assert.equal(read.step, 'reconcile');
  assert.deepEqual(read.next_action, { action: 'reconcile', args: { run_id: start.run_id } });
});

test('finished runs reject different decision replays instead of returning a false success', (t) => {
  const fx = fixture(t, 1, '短正文');
  writeFileSync(join(fx.home, 'config.toml'), '[daily-delivery]\narchive_mail = true\n');
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_settledidem-0001', max_bytes: 65536,
  }).data;
  const decision = decisionFor(start);
  const local = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision, max_bytes: 65536,
  }).data;
  const delivered = coordinate(fx, {
    operation: 'resume', run_id: start.run_id,
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash, max_bytes: 65536,
  }).data;
  assert.equal(delivered.state, 'finished');

  const conflict = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: { ...decision, summary: '已修改但不得生效的决策' }, max_bytes: 65536,
  }, 1);
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
});

test('finishing delivery offers finish only while its sealed authorization still matches', (t) => {
  const fx = fixture(t, 1, '短正文');
  writeFileSync(join(fx.home, 'config.toml'), '[daily-delivery]\narchive_mail = true\n');
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_finishloop-0001', max_bytes: 65536,
  }).data;
  const local = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor(start), max_bytes: 65536,
  }).data;
  assert.equal(local.step, 'finished');
  const matchingHash = isolatedEval(fx.env, [
    `const { contentDigest } = await import(${JSON.stringify(sourceUrl('src/cli/agent-result.js'))});`,
    `const { dailyDeliveryAuthorization } = await import(${JSON.stringify(sourceUrl('src/services/daily-workflow-effects.js'))});`,
    'process.stdout.write(contentDigest(dailyDeliveryAuthorization()));',
  ].join('\n')).trim();
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`);
  const slot = JSON.parse(readFileSync(slotPath, 'utf8'));
  slot.state = 'finishing';
  slot.delivery = {
    authorization_hash: matchingHash,
    staged: false,
    effects: {},
  };
  writeFileSync(slotPath, `${JSON.stringify(slot, null, 2)}\n`);

  const matching = coordinate(fx, {
    operation: 'resume', run_id: start.run_id, max_bytes: 65536,
  }).data;
  assert.equal(matching.step, 'continue');
  assert.deepEqual(matching.next_action, {
    action: 'finish', args: { run_id: start.run_id, mode: 'configured_delivery' },
  });
  assert.deepEqual(matching.allowed_delivery, ['archive_mail']);
  assert.deepEqual(matching.delivery_targets, { archive_mail: { scope: 'local' } });

  slot.delivery.authorization_hash = '0'.repeat(64);
  writeFileSync(slotPath, `${JSON.stringify(slot, null, 2)}\n`);
  const changed = coordinate(fx, {
    operation: 'resume', run_id: start.run_id, max_bytes: 65536,
  }).data;
  assert.equal(changed.step, 'continue');
  assert.equal(changed.state, 'finishing');
  assert.equal(changed.next_action, null);
  assert.equal(changed.allowed_delivery, undefined);
  assert.equal(changed.delivery_targets, undefined);
  assert.equal(changed.delivery_authorization_hash, undefined);

  slot.delivery.authorization_hash = matchingHash;
  writeFileSync(slotPath, `${JSON.stringify(slot, null, 2)}\n`);
  const restored = coordinate(fx, {
    operation: 'resume', run_id: start.run_id, max_bytes: 65536,
  }).data;
  assert.deepEqual(restored.next_action, matching.next_action);
});

test('daily workflow phases record mail and attachment counts', (t) => {
  const fx = fixture(t, 2, '短正文');
  writeFileSync(join(fx.home, 'config.toml'), '[daily-delivery]\narchive_mail = true\n');
  const emailIds = fx.db.prepare('SELECT id FROM emails ORDER BY id').all().map(row => row.id);
  const addAttachment = fx.db.prepare('INSERT INTO attachments (email_id,remote_id,filename,mime_type,size) VALUES (?,?,?,?,?)');
  addAttachment.run(emailIds[0], 'count-att-1', 'a.txt', 'text/plain', 1);
  addAttachment.run(emailIds[0], 'count-att-2', 'b.txt', 'text/plain', 1);
  addAttachment.run(emailIds[1], 'count-att-3', 'c.txt', 'text/plain', 1);
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_counts-0001', max_bytes: 65536 }).data;
  const local = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor(start) }).data;
  const delivered = coordinate(fx, { operation: 'resume', run_id: start.run_id,
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash }).data;
  assert.equal(delivered.step, 'finished');
  const events = new Map(fx.db.prepare(
    'SELECT event_name,input_count,attachment_count FROM pipeline_run_events WHERE run_id=?',
  ).all(start.run_id).map(event => [event.event_name, event]));
  for (const eventName of ['briefing_ready', 'analysis_started', 'analysis_completed',
    'artifacts_built', 'deploy_started', 'deploy_completed']) {
    assert.equal(events.get(eventName)?.input_count, 2, eventName);
    assert.equal(events.get(eventName)?.attachment_count, 3, eventName);
  }
});

test('coordinated handoff fails closed when attachment pagination exceeds its bound', (t) => {
  const fx = fixture(t, 1, '短正文');
  const { id: emailId } = fx.db.prepare('SELECT id FROM emails').get();
  const addAttachment = fx.db.prepare('INSERT INTO attachments (email_id,remote_id,filename,mime_type,size) VALUES (?,?,?,?,?)');
  for (let index = 1; index <= 17; index += 1)
    addAttachment.run(emailId, `large-name-${index}`, `${'a'.repeat(60000)}-${index}.txt`, 'text/plain', 1);
  const failed = coordinate(fx, { operation: 'start', correlation_id: 'dc_attlimit-0001', max_bytes: 65536 }, 1);
  assert.equal(failed.code, 'DAILY_HANDOFF_INCOMPLETE');
  assert.equal(failed.data.reason_code, 'ATTACHMENT_PAGE_LIMIT');
});

test('sealed reads preserve same-day backlog as a coordinated continuation', (t) => {
  const fx = fixture(t, 41, '短正文');
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_backlog-0001', max_bytes: 65536 }).data;
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  assert.equal(mails.length, 40);
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor({ ...start, mails }), max_bytes: 65536 }).data;
  assert.equal(finished.step, 'finished');
  assert.equal(finished.remaining_inbound, 1);
  assert.deepEqual(finished.next_action, {
    action: 'coordinate', args: { operation: 'start', after_run_id: start.run_id, max_bytes: 65536 },
  });
  const reusedCorrelation = coordinate(fx, {
    ...finished.next_action.args, correlation_id: 'dc_backlog-0001',
  }, 1);
  assert.equal(reusedCorrelation.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(reusedCorrelation.data.reason_code, 'CORRELATION_ID_CONFLICT');
  const child = coordinate(fx, { ...finished.next_action.args }).data;
  assert.notEqual(child.run_id, start.run_id);
  const read = coordinate(fx, { operation: 'read', run_id: start.run_id, packet_id: start.packet_id,
    page_start: 0, max_bytes: 65536 }).data;
  assert.equal(read.step, 'finished');
  assert.deepEqual(read.next_action, finished.next_action);
});

test('blocked daily runs preserve the same-day backlog continuation', (t) => {
  const fx = fixture(t, 41, '短正文');
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_blockedbatch-0001', max_bytes: 65536,
  }).data;
  const pages = readPacket(fx, start);
  const mails = pages.flatMap(page => page.mails);
  const finished = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor({ ...pages.at(-1), mails }), max_bytes: 65536,
  }).data;
  assert.equal(finished.remaining_inbound, 1);
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`);
  const slot = JSON.parse(readFileSync(slotPath, 'utf8'));
  Object.assign(slot, { state: 'blocked', reason_code: 'DAILY_DEPLOY_VERIFICATION_FAILED' });
  writeFileSync(slotPath, `${JSON.stringify(slot, null, 2)}\n`);

  const resumed = coordinate(fx, {
    operation: 'resume', run_id: start.run_id, max_bytes: 65536,
  }, 2).data;
  assert.equal(resumed.step, 'blocked');
  assert.equal(resumed.remaining_inbound, 1);
  assert.deepEqual(resumed.next_action, {
    action: 'coordinate',
    args: { operation: 'start', after_run_id: start.run_id, max_bytes: 65536 },
  });
});

test('blocked runs keep reconcile continuation on resume and sealed reads', (t) => {
  const fx = fixture(t, 1, '短正文');
  const start = coordinate(fx, { operation: 'start', correlation_id: 'dc_blocked-0001', max_bytes: 65536 }).data;
  const finished = coordinate(fx, { operation: 'step', run_id: start.run_id, packet_id: start.packet_id,
    decision: decisionFor(start) }).data;
  assert.equal(finished.step, 'finished');
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`);
  const slot = JSON.parse(readFileSync(slotPath, 'utf8'));
  slot.state = 'blocked';
  slot.reason_code = 'DAILY_DEPLOY_VERIFICATION_FAILED';
  slot.delivery = {
    ...(slot.delivery ?? {}), report_sync_pending: true,
    effects: { archive_mail: { status: 'failed' } },
    result: { ...(slot.delivery?.result ?? {}), verification: { scope: 'delivery', ok: false } },
  };
  writeFileSync(slotPath, `${JSON.stringify(slot, null, 2)}\n`);

  const resumed = coordinate(fx, { operation: 'resume', run_id: start.run_id, max_bytes: 65536 }, 2).data;
  assert.equal(resumed.step, 'blocked');
  assert.equal(resumed.report_sync_pending, true);
  assert.deepEqual(resumed.next_action, { action: 'reconcile', args: { run_id: start.run_id } });
  assert.deepEqual(resumed.verification, { scope: 'report', ok: true });
  assert.deepEqual(resumed.delivery_verification, { scope: 'delivery', ok: false });
  assert.deepEqual(resumed.effects, { archive_mail: { status: 'failed' } });
  assert.equal(resumed.report.counts.total, 1);
  assert.ok(Buffer.byteLength(`${JSON.stringify(resumed)}\n`) <= 65536);
  const bounded = coordinate(fx, { operation: 'resume', run_id: start.run_id, max_bytes: 4096 }, 2);
  assert.ok(Buffer.byteLength(`${JSON.stringify(bounded)}\n`) <= 4096);
  assert.equal(bounded.data.verification.ok, true);
  assert.equal(bounded.data.delivery_verification.ok, false);
  if (bounded.data.presentation) assert.equal(typeof bounded.data.presentation.markdown, 'string');
  else {
    assert.equal(bounded.data.presentation_omitted, true);
    assert.equal(bounded.data.report_next_action?.action, 'read');
  }
  const tight = coordinate(fx, { operation: 'resume', run_id: start.run_id, max_bytes: 1024 }, 1);
  assert.equal(tight.code, 'OUTPUT_BUDGET_TOO_SMALL');
  assert.ok(Buffer.byteLength(`${JSON.stringify(tight)}\n`) <= 1024);
  assert.equal(tight.data.next_action?.action, 'coordinate');
  assert.equal(tight.data.next_action?.args?.operation, 'resume');
  assert.ok(tight.data.next_action?.args?.max_bytes > 1024);
  const read = coordinate(fx, { operation: 'read', run_id: start.run_id, packet_id: start.packet_id,
    page_start: 0, max_bytes: 65536 }, 2).data;
  assert.equal(read.step, 'blocked');
  assert.equal(read.report_sync_pending, true);
  assert.deepEqual(read.next_action, resumed.next_action);
});

test('blocked responses project public fields and never expose the raw slot or delivery authorization', (t) => {
  const fx = fixture(t, 1, '短正文');
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_blockproj-0001', max_bytes: 65536,
  }).data;
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`);
  const slot = JSON.parse(readFileSync(slotPath, 'utf8'));
  Object.assign(slot, {
    state: 'blocked',
    reason_code: 'SNAPSHOT_MISMATCH',
    delivery: { authorization: { feishu_card: { cli: '/private/bin/lark', userId: 'ou_private' } } },
  });
  writeFileSync(slotPath, `${JSON.stringify(slot, null, 2)}\n`);

  const blocked = coordinate(fx, {
    operation: 'resume', run_id: start.run_id, max_bytes: 2048,
  }, 2);
  assert.equal(blocked.data.step, 'blocked');
  assert.equal(blocked.data.delivery, undefined);
  assert.equal(blocked.data.coordination, undefined);
  assert.equal(blocked.data.previews, undefined);
  assert.equal(blocked.data.account_hash, undefined);
  assert.equal(blocked.data.fingerprint, undefined);
  assert.ok(Buffer.byteLength(`${JSON.stringify(blocked)}\n`) <= 2048);
});

test('blocked recovery executes safe begin and advances recoverable runs', (t) => {
  const rejected = fixture(t, 1, '短正文');
  const rejectedStart = coordinate(rejected, {
    operation: 'start', correlation_id: 'dc_rejected-0001', max_bytes: 65536,
  }).data;
  const rejectedSlotPath = join(rejected.data, 'daily-workflow', 'dates', `${rejectedStart.report_date}.json`);
  const rejectedSlot = JSON.parse(readFileSync(rejectedSlotPath, 'utf8'));
  Object.assign(rejectedSlot, {
    state: 'blocked', reason_code: 'ANALYSIS_INPUT_REJECTED', validation_attempts: 2,
    last_rejection: {
      hash: 'a'.repeat(64),
      data: {
        failure_stage: 'validate', business_write_started: false,
        validation_issues: [{ path: '/analysis/messages', reason: 'ORDERED_COVERAGE_REQUIRED' }],
      },
    },
  });
  writeFileSync(rejectedSlotPath, `${JSON.stringify(rejectedSlot, null, 2)}\n`);
  const rejectedResume = coordinate(rejected, {
    operation: 'resume', run_id: rejectedStart.run_id, max_bytes: 65536,
  }).data;
  assert.equal(rejectedResume.step, 'analyze');
  assert.equal(rejectedResume.state, 'needs_analysis');
  assert.equal(rejectedResume.run_id, rejectedStart.run_id);
  assert.notEqual(
    JSON.parse(readFileSync(rejectedSlotPath, 'utf8')).state,
    'blocked',
  );

  const oversized = fixture(t, 1, '短正文');
  const oversizedStart = coordinate(oversized, {
    operation: 'start', correlation_id: 'dc_retryplan-0001', max_bytes: 65536,
  }).data;
  const oversizedSlotPath = join(oversized.data, 'daily-workflow', 'dates', `${oversizedStart.report_date}.json`);
  const oversizedSlot = JSON.parse(readFileSync(oversizedSlotPath, 'utf8'));
  Object.assign(oversizedSlot, { state: 'blocked', reason_code: 'ANALYSIS_PLAN_TOO_LARGE' });
  delete oversizedSlot.analysis_capacity;
  writeFileSync(oversizedSlotPath, `${JSON.stringify(oversizedSlot, null, 2)}\n`);
  const recovered = coordinate(oversized, {
    operation: 'resume', run_id: oversizedStart.run_id, max_bytes: 65536,
  }).data;
  assert.equal(recovered.step, 'analyze');
  assert.equal(recovered.state, 'needs_analysis');
  assert.match(recovered.packet_id, /^dpkt_[a-f0-9]{32}$/);
  const finished = coordinate(oversized, {
    operation: 'step', run_id: recovered.run_id, packet_id: recovered.packet_id,
    decision: decisionFor(recovered), max_bytes: 65536,
  }).data;
  assert.equal(finished.step, 'finished');
  assert.equal(finished.verification.ok, true);

  const unsafe = fixture(t, 1, '短正文');
  const unsafeStart = coordinate(unsafe, {
    operation: 'start', correlation_id: 'dc_unsafe-0001', max_bytes: 65536,
  }).data;
  const unsafeSlotPath = join(unsafe.data, 'daily-workflow', 'dates', `${unsafeStart.report_date}.json`);
  const unsafeSlot = JSON.parse(readFileSync(unsafeSlotPath, 'utf8'));
  Object.assign(unsafeSlot, {
    state: 'blocked', reason_code: 'ANALYSIS_INPUT_REJECTED', validation_attempts: 2, pending: true,
    last_rejection: {
      hash: 'b'.repeat(64),
      data: {
        failure_stage: 'validate', business_write_started: false,
        validation_issues: [{ path: '/analysis/messages', reason: 'ORDERED_COVERAGE_REQUIRED' }],
      },
    },
  });
  writeFileSync(unsafeSlotPath, `${JSON.stringify(unsafeSlot, null, 2)}\n`);
  const stillBlocked = coordinate(unsafe, {
    operation: 'resume', run_id: unsafeStart.run_id, max_bytes: 65536,
  }, 2).data;
  assert.equal(stillBlocked.step, 'blocked');
  assert.equal(stillBlocked.recovery?.reason_code, 'VALIDATION_RECOVERY_WRITE_MARKER');
  assert.equal(stillBlocked.next_action, null);
});

test('resume on a blocked run persists a new correlation alias before returning', (t) => {
  const fx = fixture(t, 1, '短正文');
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_blockalias-0000', max_bytes: 65536,
  }).data;
  const slotPath = join(fx.data, 'daily-workflow', 'dates', `${start.report_date}.json`);
  const slot = JSON.parse(readFileSync(slotPath, 'utf8'));
  Object.assign(slot, { state: 'blocked', reason_code: 'SNAPSHOT_MISMATCH' });
  writeFileSync(slotPath, `${JSON.stringify(slot, null, 2)}\n`);
  const alias = 'dc_blockalias-0001';
  const blocked = coordinate(fx, {
    operation: 'resume', run_id: start.run_id, correlation_id: alias, max_bytes: 65536,
  }, 2).data;
  assert.equal(blocked.step, 'blocked');
  const stored = JSON.parse(readFileSync(slotPath, 'utf8'));
  assert.ok(stored.coordination.correlation_ids.includes(alias));
  const byAlias = coordinate(fx, {
    operation: 'resume', correlation_id: alias, max_bytes: 65536,
  }, 2).data;
  assert.equal(byAlias.run_id, start.run_id);
  assert.equal(byAlias.step, 'blocked');
});

test('tight max_bytes replays a sealed decision and completes configured delivery without pre-shrinking', (t) => {
  const fx = fixture(t, 8, '短正文');
  writeFileSync(join(fx.home, 'config.toml'), '[daily-delivery]\narchive_mail = true\n');
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_tightfinish-0001', max_bytes: 65536,
  }).data;
  const decision = decisionFor(start);
  const finished = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision, max_bytes: 65536,
  }).data;
  assert.equal(finished.step, 'finished');

  const replayEnvelope = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision, max_bytes: 1280,
  });
  assert.ok(Buffer.byteLength(`${JSON.stringify(replayEnvelope)}\n`) <= 1280);
  assert.equal(replayEnvelope.data.step, 'finished');
  assert.equal(replayEnvelope.data.replayed, true);

  const deliveryInput = {
    operation: 'resume', run_id: start.run_id,
    approved_components: finished.allowed_delivery,
    delivery_authorization_hash: finished.delivery_authorization_hash,
    max_bytes: 1280,
  };
  const deliveredEnvelope = coordinate(fx, deliveryInput);
  assert.ok(Buffer.byteLength(`${JSON.stringify(deliveredEnvelope)}\n`) <= 1280);
  assert.equal(deliveredEnvelope.data.step, 'finished');
  assert.equal(deliveredEnvelope.data.verification.ok, true);
  assert.equal(deliveredEnvelope.data.effects.archive_mail.archived, 8);

  const replayDelivery = coordinate(fx, deliveryInput);
  assert.ok(Buffer.byteLength(`${JSON.stringify(replayDelivery)}\n`) <= 1280);
  assert.equal(replayDelivery.data.effects.archive_mail.archived, 8);
});

test('knowledge_review stays within max_bytes, preserves every candidate and completes configured decisions', (t) => {
  const fx = fixture(t, 0);
  const account = 'daily-fixture@example.test';
  writeFileSync(join(fx.home, 'config.toml'), [
    '[user]', `email = "${account}"`, '[daily-delivery]', 'knowledge = true', '',
  ].join('\n'));
  writeFileSync(join(fx.data, 'knowledge-trust-policy.json'), JSON.stringify({
    version: 1, account_namespace: account,
    channels: [{ channel_id: 'test_rules', enabled: true, scope: 'personal', knowledge_types: ['formal_rule'],
      source_match: { sender: 'rules@example.test' } }],
  }));
  const mailIndex = insertInbound(fx.db, {
    subject: '合成发布制度', from_addr: 'rules@example.test',
    text_body: '项目发布制度持续执行，要求双人审核，直至正式替代。',
  });
  fx.db.prepare("UPDATE emails SET api_mid='knowledge-mid' WHERE id=?").run(mailIndex);
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_knowledge3-0001', max_bytes: 65536,
  }).data;
  const ref = `mail:${mailIndex}`;
  const claim = '长'.repeat(4095);
  const proposalIds = ['proposal_long_a', 'proposal_long_b', 'proposal_long_c'];
  const proposals = proposalIds.map((proposalId, index) => ({
    proposal_id: proposalId, claim: `${claim}${index}`, scope: 'personal', type: 'formal_rule',
    evidence_refs: [ref], validity: { expected_valid_days: null, valid_until: null, review_after: null,
      basis_refs: [ref], basis: '据'.repeat(4096) }, reuse_reason: '复'.repeat(4096),
  }));
  const decision = decisionFor(start, {
    messages: [{ mail_index: mailIndex, facts: ['发布制度长期执行'], interpretation: '正式发布规则',
      action_state: 'none', knowledge_assessment: { decision: 'candidate', reason: '持续生效' } }],
    knowledge_proposals: proposals,
  });
  const local = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision, max_bytes: 65536,
  }).data;
  assert.equal(local.step, 'finished');
  assert.deepEqual(local.allowed_delivery, ['knowledge']);

  const maxBytes = 65536;
  const first = coordinate(fx, {
    operation: 'resume', run_id: start.run_id,
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash, max_bytes: maxBytes,
  });
  assert.ok(Buffer.byteLength(`${JSON.stringify(first)}\n`) <= maxBytes);
  assert.equal(first.data.step, 'knowledge_review');
  assert.equal(first.data.knowledge_fragmented, true);
  const fragments = [];
  let expectedOffset = 0;
  let page = first;
  while (page.data.knowledge_fragmented) {
    const fragment = page.data.knowledge_fragment;
    assert.equal(fragment.start_offset, expectedOffset);
    assert.ok(fragment.end_offset > fragment.start_offset);
    expectedOffset = fragment.end_offset;
    fragments.push(fragment.fragment);
    if (fragment.final) break;
    page = coordinate(fx, { ...page.data.next_action.args });
    assert.ok(Buffer.byteLength(`${JSON.stringify(page)}\n`) <= maxBytes);
  }
  assert.ok(fragments.length > 1, 'three maximum-size candidates must span multiple pages');
  const review = JSON.parse(fragments.join(''));
  assert.equal(review.knowledge_decisions_required.length, 3);
  for (const candidate of review.candidates) {
    assert.equal(candidate.dedup.complete, true);
    assert.ok(proposals.some(proposal => proposal.claim === candidate.candidate.claim));
  }
  const decisions = proposalIds.map(proposalId => ({ proposal_id: proposalId, decision: 'skip' }));
  const delivered = coordinate(fx, {
    operation: 'step', run_id: start.run_id,
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash,
    knowledge_decisions: decisions, max_bytes: 4096,
  });
  assert.ok(Buffer.byteLength(`${JSON.stringify(delivered)}\n`) <= 4096);
  assert.equal(delivered.data.step, 'finished');
  assert.equal(delivered.data.effects.knowledge.status, 'skipped');
  assert.equal(delivered.data.effects.knowledge.candidates.length, 3);
  const changedDecision = [{ proposal_id: proposalIds[0], decision: 'create' },
    ...decisions.slice(1)];
  const conflict = coordinate(fx, {
    operation: 'step', run_id: start.run_id,
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash,
    knowledge_decisions: changedDecision, max_bytes: 4096,
  }, 1);
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
  const emptyConflict = coordinate(fx, {
    operation: 'step', run_id: start.run_id,
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash,
    knowledge_decisions: [], max_bytes: 4096,
  }, 1);
  assert.equal(emptyConflict.code, 'IDEMPOTENCY_CONFLICT');
});

test('knowledge_review fragments a single candidate under a tight 2048-byte budget', (t) => {
  const fx = fixture(t, 0);
  const account = 'daily-fixture@example.test';
  writeFileSync(join(fx.home, 'config.toml'), [
    '[user]', `email = "${account}"`, '[daily-delivery]', 'knowledge = true', '',
  ].join('\n'));
  writeFileSync(join(fx.data, 'knowledge-trust-policy.json'), JSON.stringify({
    version: 1, account_namespace: account,
    channels: [{ channel_id: 'test_rules', enabled: true, scope: 'personal', knowledge_types: ['formal_rule'],
      source_match: { sender: 'rules@example.test' } }],
  }));
  const mailIndex = insertInbound(fx.db, {
    subject: '合成单条长规则', from_addr: 'rules@example.test',
    text_body: '项目发布制度持续执行，要求双人审核，直至正式替代。',
  });
  fx.db.prepare("UPDATE emails SET api_mid='knowledge-one-mid' WHERE id=?").run(mailIndex);
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_knowledge1-0001', max_bytes: 65536,
  }).data;
  const ref = `mail:${mailIndex}`;
  const longClaim = '长'.repeat(4096);
  const decision = decisionFor(start, {
    messages: [{ mail_index: mailIndex, facts: ['发布制度长期执行'], interpretation: '正式发布规则',
      action_state: 'none', knowledge_assessment: { decision: 'candidate', reason: '持续生效' } }],
    knowledge_proposals: [{ proposal_id: 'proposal_long_one', claim: longClaim, scope: 'personal',
      type: 'formal_rule', evidence_refs: [ref], validity: { expected_valid_days: null,
        valid_until: null, review_after: null, basis_refs: [ref], basis: '持续执行依据' },
      reuse_reason: '后续复核规则' }],
  });
  const local = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision, max_bytes: 65536,
  }).data;
  const firstPage = coordinate(fx, {
    operation: 'resume', run_id: start.run_id,
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash, max_bytes: 1024,
  });
  assert.ok(Buffer.byteLength(`${JSON.stringify(firstPage)}\n`) <= 1024);
  assert.equal(firstPage.data.knowledge_fragmented, true);
  assert.match(firstPage.data.knowledge_snapshot_id, /^dks_[a-f0-9]{32}$/);
  assert.equal(firstPage.data.next_action?.action, 'coordinate');
  assert.equal(firstPage.data.next_action?.args?.operation, 'read');
  assert.equal(firstPage.data.next_action?.args?.knowledge_snapshot_id, firstPage.data.knowledge_snapshot_id);
  assert.equal(firstPage.data.next_action?.args?.knowledge_offset, firstPage.data.knowledge_fragment.end_offset);
  const maxBytes = 2048;
  let page = coordinate(fx, {
    operation: 'resume', run_id: start.run_id,
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash, max_bytes: maxBytes,
  });
  assert.ok(Buffer.byteLength(`${JSON.stringify(page)}\n`) <= maxBytes);
  const fragments = [];
  let expectedOffset = 0;
  let staleContinuation = firstPage.data.next_action;
  while (page.data.knowledge_fragmented) {
    const fragment = page.data.knowledge_fragment;
    assert.equal(fragment.start_offset, expectedOffset);
    assert.ok(fragment.end_offset > fragment.start_offset);
    expectedOffset = fragment.end_offset;
    fragments.push(fragment.fragment);
    if (fragment.final) break;
    page = coordinate(fx, { ...page.data.next_action.args });
    assert.ok(Buffer.byteLength(`${JSON.stringify(page)}\n`) <= maxBytes);
  }
  assert.ok(fragments.length > 1, 'a 40KB+ candidate must be split across 2048-byte pages');
  const review = JSON.parse(fragments.join(''));
  assert.equal(review.candidates[0].candidate.claim, longClaim);
  assert.equal(review.candidates[0].dedup.complete, true);
  assert.ok(staleContinuation?.args?.knowledge_snapshot_id);
  writeFileSync(join(fx.home, 'config.toml'), [
    '[user]', `email = "${account}"`, '[daily-delivery]',
    'knowledge = true', 'archive_mail = true', '',
  ].join('\n'));
  const changed = coordinate(fx, { ...staleContinuation.args }, 1);
  assert.equal(changed.code, 'KNOWLEDGE_SNAPSHOT_CHANGED');
  assert.equal(changed.data.next_action?.args?.knowledge_offset, 0);
});

test('knowledge_review keeps the structured candidates response when it fits', (t) => {
  const fx = fixture(t, 0);
  const account = 'daily-fixture@example.test';
  writeFileSync(join(fx.home, 'config.toml'), [
    '[user]', `email = "${account}"`, '[daily-delivery]', 'knowledge = true', '',
  ].join('\n'));
  writeFileSync(join(fx.data, 'knowledge-trust-policy.json'), JSON.stringify({
    version: 1, account_namespace: account,
    channels: [{ channel_id: 'test_rules', enabled: true, scope: 'personal', knowledge_types: ['formal_rule'],
      source_match: { sender: 'rules@example.test' } }],
  }));
  const mailIndex = insertInbound(fx.db, {
    subject: '合成短规则', from_addr: 'rules@example.test',
    text_body: '项目发布制度持续执行，要求双人审核，直至正式替代。',
  });
  fx.db.prepare("UPDATE emails SET api_mid='knowledge-short-mid' WHERE id=?").run(mailIndex);
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_knowledgeshort-0001', max_bytes: 65536,
  }).data;
  const ref = `mail:${mailIndex}`;
  const decision = decisionFor(start, {
    messages: [{ mail_index: mailIndex, facts: ['发布制度长期执行'], interpretation: '正式发布规则',
      action_state: 'none', knowledge_assessment: { decision: 'candidate', reason: '持续生效' } }],
    knowledge_proposals: [{ proposal_id: 'proposal_short', claim: '项目发布执行双人审核', scope: 'personal',
      type: 'formal_rule', evidence_refs: [ref], validity: { expected_valid_days: null, valid_until: null,
        review_after: null, basis_refs: [ref], basis: '制度持续执行直至替代' },
      reuse_reason: '后续发布审核复用' }],
  });
  const local = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision, max_bytes: 65536,
  }).data;
  const review = coordinate(fx, {
    operation: 'resume', run_id: start.run_id,
    approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash, max_bytes: 65536,
  }).data;
  assert.equal(review.step, 'knowledge_review');
  assert.equal(review.knowledge_fragmented, undefined);
  assert.equal(review.candidates.length, 1);
  assert.equal(review.candidates[0].candidate.claim, '项目发布执行双人审核');
  assert.equal(review.candidates[0].dedup.complete, true);
  assert.deepEqual(review.next_action, {
    action: 'coordinate', args: { operation: 'step', run_id: start.run_id, packet_id: start.packet_id },
  });
});

test('knowledge_review re-reads live dedup candidates after a paged response', (t) => {
  const fx = fixture(t, 0);
  const account = 'daily-fixture@example.test';
  writeFileSync(join(fx.home, 'config.toml'), [
    '[user]', `email = "${account}"`, '[daily-delivery]', 'knowledge = true', '',
  ].join('\n'));
  writeFileSync(join(fx.data, 'knowledge-trust-policy.json'), JSON.stringify({
    version: 1, account_namespace: account,
    channels: [{ channel_id: 'test_rules', enabled: true, scope: 'personal', knowledge_types: ['formal_rule'],
      source_match: { sender: 'rules@example.test' } }],
  }));
  const mailIndex = insertInbound(fx.db, {
    subject: '合成发布制度', from_addr: 'rules@example.test',
    text_body: '项目发布制度持续执行，要求双人审核，直至正式替代。',
  });
  fx.db.prepare("UPDATE emails SET api_mid='knowledge-live-mid' WHERE id=?").run(mailIndex);
  const start = coordinate(fx, {
    operation: 'start', correlation_id: 'dc_knowledgelive-0001', max_bytes: 65536,
  }).data;
  const ref = `mail:${mailIndex}`;
  const proposalId = 'proposal_live_dedup';
  const claim = '项目发布制度要求双人审核并持续执行至正式替代。'.repeat(120);
  const decision = decisionFor(start, {
    messages: [{ mail_index: mailIndex, facts: ['发布制度长期执行'], interpretation: '正式发布规则',
      action_state: 'none', knowledge_assessment: { decision: 'candidate', reason: '持续生效' } }],
    knowledge_proposals: [{ proposal_id: proposalId, claim, scope: 'personal',
      type: 'formal_rule', evidence_refs: [ref], validity: { expected_valid_days: null,
        valid_until: null, review_after: null, basis_refs: [ref], basis: '持续执行依据' },
      reuse_reason: '后续复核规则' }],
  });
  const local = coordinate(fx, {
    operation: 'step', run_id: start.run_id, packet_id: start.packet_id, decision, max_bytes: 65536,
  }).data;
  const authorization = {
    run_id: start.run_id, approved_components: local.allowed_delivery,
    delivery_authorization_hash: local.delivery_authorization_hash,
  };
  const before = coordinate(fx, { operation: 'resume', ...authorization, max_bytes: 2048 });
  assert.equal(before.data.step, 'knowledge_review');
  assert.equal(before.data.knowledge_fragmented, true);

  const written = createWriteService({ db: fx.db }).execute({
    principal: createLocalCliPrincipal(),
    commands: [{
      request_id: 'req_daily_knowledge_live_0001', scope_id: 'personal', action: 'create',
      title: '项目发布双人审核制度', claim,
      document: { schema_version: 1, blocks: [{ id: 'bk_live_dedup', kind: 'paragraph',
        text: claim, citation_ids: [] }] },
      citations: [], kind: 'rule', sensitivity: 'normal',
    }],
  }).results[0];
  assert.equal(written.outcome, 'created', JSON.stringify(written.error));

  const live = coordinate(fx, {
    operation: 'read', run_id: start.run_id, knowledge_offset: 0, max_bytes: 65536,
  }).data;
  assert.equal(live.step, 'knowledge_review');
  assert.equal(live.knowledge_fragmented, undefined);
  assert.equal(live.candidates[0].dedup.complete, true);
  assert.ok(live.candidates[0].dedup.items.some(item => item.entry_id === written.entry_id));

  const submitted = coordinate(fx, {
    operation: 'step', ...authorization, knowledge_decisions: [{ proposal_id: proposalId, decision: 'skip' }],
    max_bytes: 4096,
  }).data;
  assert.equal(submitted.step, 'finished');
  assert.equal(submitted.effects.knowledge.status, 'skipped');
});
