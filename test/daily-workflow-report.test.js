import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'daily-workflow-report-test-'));
Object.assign(process.env, { HOME: home, ZYMAIL_HOME: home, XDG_DATA_HOME: home });
after(() => rmSync(home, { recursive: true, force: true }));
const { buildPresentationHints, makeDailyWorkflowReport, pageDailyWorkflowReport, projectDailyWorkflowReport } =
  await import('../src/services/daily-workflow-report.js');
const { createAgentResult } = await import('../src/cli/agent-result.js');

const slot = {
  run_id: 'daily-wf-2026-11-26-00000000-0000-4000-8000-000000000001',
  report_date: '2026-11-26',
  counts: { total: 23, p0: 1, p1: 21, p2: 1 },
};

const measure = data => Buffer.byteLength(`${JSON.stringify(createAgentResult({
  command: 'daily-workflow',
  data: { ...slot, ...data, next_action: data.report_has_more ? {
    action: 'read', args: { run_id: slot.run_id, section: 'report', offset: data.report_next_offset },
  } : null },
}))}\n`);

function message(index, level) {
  return { message_id: `synthetic-${index}`, mail_index: index, level, subject: `合成邮件 ${index}`,
    facts: [`合成事实 ${index}`], interpretation: '需核实影响', action_state: 'unknown' };
}

function collectPages(report, maxBytes) {
  const records = [];
  let offset = 0;
  do {
    const page = pageDailyWorkflowReport(report, { offset, maxBytes, measure });
    assert.ok(measure(page) <= maxBytes);
    assert.equal(page.report_has_more, page.report_next_offset !== null);
    assert.ok(page.report_records.length);
    records.push(...page.report_records);
    assert.ok(page.report_next_offset === null || page.report_next_offset > offset);
    offset = page.report_next_offset;
  } while (offset !== null);
  return records;
}

test('report preserves all priorities, P2 risk, and independently traceable action evidence', () => {
  const deadline_sources = [{ date: '2026-11-27', role: 'self_review', ref_id: 'attachment:1', applies_to: '审核' }];
  const action = { message_id: 'synthetic-22', description: '审核材料', disposition: 'relate', deadline: null,
    priority: 'high', outcome: '反馈审批结论', responsibility: { kind: 'coordinate', evidence_refs: ['mail:22'] },
    evidence_refs: ['mail:22', 'attachment:1'], existing_action: { action_id: 6, version: 2 }, deadline_sources };
  const report = makeDailyWorkflowReport(slot, { summary: '优先确认停机影响', connections: [], actions: [action],
    shard_summaries: [{ shard_index: 0, summary: '首批邮件包含停机风险' }],
    messages: [...Array.from({ length: 21 }, (_, index) => message(index + 1, 'P1')),
      message(22, 'P0'), { ...message(23, 'P2'), facts: ['停机会延迟交付'],
        risk: '停机影响交付', evidence_gaps: ['维护窗口待确认'] }],
  });
  assert.deepEqual(report.priorities.map(mail => mail.mail_index), [22, ...Array.from({ length: 21 }, (_, i) => i + 1)]);
  assert.deepEqual(report.other_messages[0].facts, ['停机会延迟交付']);
  assert.equal(report.other_messages[0].action_state, 'unknown');
  assert.equal(report.other_messages[0].risk, '停机影响交付');
  assert.deepEqual(report.other_messages[0].evidence_gaps, ['维护窗口待确认']);
  assert.deepEqual(collectPages(report, 16384).find(record => record.kind === 'shard_summary'),
    { kind: 'shard_summary', value: { shard_index: 0, summary: '首批邮件包含停机风险' } });
  const { message_id, ...expected } = action;
  assert.deepEqual(report.actions[0], { ...expected, mail_index: 22 });
});

test('small reports are available in one envelope with ordinary typed records', () => {
  const report = makeDailyWorkflowReport(slot, { summary: '优先确认风险', messages: [message(1, 'P0'), message(2, 'P2')],
    actions: [], connections: [{ topic: '共用窗口' }] });
  const preview = projectDailyWorkflowReport(report, { maxBytes: 16384, measure });
  assert.deepEqual(preview, { report, report_has_more: false, report_next_offset: null });
  const records = collectPages(report, 16384);
  assert.deepEqual(records, [
    { kind: 'summary', value: report.summary }, { kind: 'priority', value: report.priorities[0] },
    { kind: 'other_message', value: report.other_messages[0] }, { kind: 'connection', value: report.connections[0] },
  ]);
});

test('a bounded preview leads with P0 and continues without omission or duplicate ordinary records', () => {
  const report = makeDailyWorkflowReport(slot, { summary: '停机排在前面', actions: [], connections: [],
    messages: [...Array.from({ length: 21 }, (_, index) => message(index + 1, 'P1')), message(22, 'P0'), message(23, 'P2')],
  });
  const maxBytes = 1250;
  const preview = projectDailyWorkflowReport(report, { maxBytes, measure });
  assert.ok(measure(preview) <= maxBytes);
  assert.equal(preview.report.priorities[0].mail_index, 22);
  assert.equal(preview.report_has_more, true);
  const indexes = [...preview.report.priorities, ...preview.report.other_messages].map(mail => mail.mail_index);
  let offset = preview.report_next_offset;
  while (offset !== null) {
    const page = pageDailyWorkflowReport(report, { offset, maxBytes, measure });
    assert.ok(measure(page) <= maxBytes);
    assert.ok(page.report_records.every(record => record.value));
    indexes.push(...page.report_records.map(record => record.value.mail_index));
    offset = page.report_next_offset;
  }
  assert.deepEqual(indexes, [...report.priorities, ...report.other_messages].map(mail => mail.mail_index));
});

test('oversized records and summaries round-trip through byte-bounded Unicode fragments', () => {
  const text = '审计🧾"\\\n\u0001'.repeat(300);
  const report = makeDailyWorkflowReport(slot, { summary: text, actions: [], connections: [],
    messages: [{ ...message(1, 'P0'), interpretation: text }],
  });
  const maxBytes = 1200;
  const preview = projectDailyWorkflowReport(report, { maxBytes, measure });
  assert.ok(measure(preview) <= maxBytes);
  assert.ok(preview.report.summary.length > 0);
  assert.ok(text.startsWith(preview.report.summary));
  assert.equal(preview.report_has_more, true);
  const fragments = collectPages(report, maxBytes);
  for (const [kind, expected] of [['summary', text], ['priority', report.priorities[0]]]) {
    const parts = fragments.filter(record => record.kind === kind);
    assert.ok(parts.length > 1);
    let offset = 0;
    for (const part of parts) {
      assert.equal(part.encoding, 'json');
      assert.equal(part.start_offset, offset);
      assert.equal(part.end_offset - offset, Array.from(part.fragment).length);
      offset = part.end_offset;
    }
    assert.deepEqual(JSON.parse(parts.map(record => record.fragment).join('')), expected);
  }
});

test('report paging rejects out-of-range offsets and budgets without room for progress', () => {
  const report = makeDailyWorkflowReport(slot, { summary: '审'.repeat(1_000), messages: [], actions: [], connections: [] });
  assert.throws(() => pageDailyWorkflowReport(report, { offset: Number.MAX_SAFE_INTEGER, maxBytes: 16384, measure }),
    { code: 'INVALID_ARGUMENT' });
  assert.throws(() => pageDailyWorkflowReport(report, { maxBytes: 512, measure }),
    { code: 'OUTPUT_BUDGET_TOO_SMALL' });
  assert.throws(() => projectDailyWorkflowReport(report, { maxBytes: 512, measure }),
    { code: 'OUTPUT_BUDGET_TOO_SMALL' });
});

test('buildPresentationHints derives signals, promoted P2 indexes, and deterministic action order without mutating report', () => {
  const report = makeDailyWorkflowReport(slot, {
    summary: '行动排序与信号测试',
    connections: [],
    messages: [
      { ...message(1, 'P1'), risk: 'P1 风险' },
      { ...message(2, 'P0'), evidence_gaps: ['缺口'] },
      { ...message(3, 'P2'), risk: 'P2 风险 3' },
      { ...message(4, 'P2') },
    ],
    actions: [
      { message_id: 'synthetic-1', description: 'P1 低优 suggest', disposition: 'suggest', deadline: null, priority: 'low', outcome: null, responsibility: null, evidence_refs: ['mail:1'], existing_action: null, deadline_sources: [] },
      { message_id: 'synthetic-2', description: 'P0 normal', disposition: 'create', deadline: '2026-11-29', priority: 'normal', outcome: '完成', responsibility: { kind: 'perform', evidence_refs: ['mail:2'] }, evidence_refs: ['mail:2'], existing_action: null, deadline_sources: [] },
      { message_id: 'synthetic-2', description: 'P0 high', disposition: 'create', deadline: '2026-11-30', priority: 'high', outcome: '完成', responsibility: { kind: 'perform', evidence_refs: ['mail:2'] }, evidence_refs: ['mail:2'], existing_action: null, deadline_sources: [] },
    ],
  });
  const snapshot = JSON.stringify(report);
  const hints = buildPresentationHints(report);
  assert.equal(JSON.stringify(report), snapshot);
  assert.deepEqual(hints, {
    signals: {
      risk_count: 2,
      action_create_count: 2,
      action_relate_count: 0,
      action_suggest_count: 1,
      action_needs_evidence_count: 0,
      gap_count: 1,
    },
    promoted_p2_indexes: [3],
    action_order_indexes: [2, 1, 0],
  });
});

test('includePresentationHints attaches hints on first page and degrades to presentation_hints_omitted under tight budgets', () => {
  const report = makeDailyWorkflowReport(slot, {
    summary: '摘要'.repeat(40),
    connections: [],
    messages: [
      { ...message(1, 'P0'), risk: '核心风险' },
      { ...message(2, 'P2'), risk: '隐性P2风险' },
    ],
    actions: [
      { message_id: 'synthetic-1', description: '行动描述', disposition: 'create', deadline: '2026-11-28', priority: 'high', outcome: '交付', responsibility: { kind: 'perform', evidence_refs: ['mail:1'] }, evidence_refs: ['mail:1'], existing_action: null, deadline_sources: [] },
    ],
  });

  const generous = projectDailyWorkflowReport(report, { maxBytes: 16384, measure, includePresentationHints: true });
  assert.ok(generous.presentation_hints);
  assert.equal(generous.presentation_hints_omitted, undefined);
  assert.deepEqual(generous.presentation_hints.promoted_p2_indexes, [2]);

  // Measure minimal envelope with omitted hints vs with full hints so tight budget forces fallback
  const omittedFloor = measure({ report: { run_id: report.run_id, report_date: report.report_date, counts: report.counts, summary: '摘', priorities: [], actions: [], other_messages: [], connections: [], summary_truncated: true }, presentation_hints_omitted: true, report_has_more: true, report_next_offset: 0 });
  const withHintsFloor = measure({ report: { run_id: report.run_id, report_date: report.report_date, counts: report.counts, summary: '摘', priorities: [], actions: [], other_messages: [], connections: [], summary_truncated: true }, presentation_hints: buildPresentationHints(report), report_has_more: true, report_next_offset: 0 });
  const tightProjectBudget = Math.floor((omittedFloor + withHintsFloor) / 2);
  const degradedProject = projectDailyWorkflowReport(report, { maxBytes: tightProjectBudget, measure, includePresentationHints: true });
  assert.equal(degradedProject.presentation_hints, undefined);
  assert.equal(degradedProject.presentation_hints_omitted, true);
  assert.ok(measure(degradedProject) <= tightProjectBudget);

  // Page 0 attaches hints when budget permits; subsequent offset never attaches hints
  const firstPage = pageDailyWorkflowReport(report, { offset: 0, maxBytes: 16384, measure, includePresentationHints: true });
  assert.ok(firstPage.presentation_hints);
  const nextPage = pageDailyWorkflowReport(report, { offset: 4 * 1024 * 1024, maxBytes: 16384, measure, includePresentationHints: false });
  assert.equal(nextPage.presentation_hints, undefined);
  assert.equal(nextPage.presentation_hints_omitted, undefined);

  // Tight page 0 budget falls back to presentation_hints_omitted: true
  const pageOmittedFloor = measure({ report_records: [{ kind: 'summary', encoding: 'json', record_index: 0, fragment: '"摘', start_offset: 0, end_offset: 2, final: false }], presentation_hints_omitted: true, report_has_more: true, report_next_offset: 2 });
  const pageWithHintsFloor = measure({ report_records: [{ kind: 'summary', encoding: 'json', record_index: 0, fragment: '"摘', start_offset: 0, end_offset: 2, final: false }], presentation_hints: buildPresentationHints(report), report_has_more: true, report_next_offset: 2 });
  const tightPageBudget = Math.floor((pageOmittedFloor + pageWithHintsFloor) / 2);
  const degradedPage = pageDailyWorkflowReport(report, { offset: 0, maxBytes: tightPageBudget, measure, includePresentationHints: true });
  assert.equal(degradedPage.presentation_hints, undefined);
  assert.equal(degradedPage.presentation_hints_omitted, true);
  assert.ok(measure(degradedPage) <= tightPageBudget);
});
