import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'daily-workflow-presentation-test-'));
Object.assign(process.env, { HOME: home, ZYMAIL_HOME: home, XDG_DATA_HOME: home });
after(() => rmSync(home, { recursive: true, force: true }));
const { buildFeishuEnvelope, buildMarkdownArtifact } = await import('../src/artifacts/builders.js');

function reportFixture() {
  const briefing = JSON.parse(readFileSync(new URL('./fixtures/contracts/briefing-v2.json', import.meta.url), 'utf8'));
  briefing.emails.push(...Array.from({ length: 13 }, (_, index) => ({
    mail_index: index + 13, message_id: `synthetic-${index + 13}`, level: 'P2', subject: `例行提醒 ${index + 13}`,
    from: 'fixture@example.test', date: '2026-08-27T09:00:00+08:00', text: '例行事项',
  })));
  briefing.new_count = briefing.emails.length;
  briefing.cursor.end_inclusive = 25;
  const source = briefing.emails[0];
  const context = { run_id: briefing.run_id, fingerprint: 'synthetic-context', tasks: [] };
  const evidence = { run_id: briefing.run_id, refs: ['mail:11', 'attachment:7'].map(ref_id => ({
    ref_id, message_id: source.message_id, read_ranges: [{ start: 0, end: 1 }],
  })) };
  const analysis = { schema_version: 2, pipeline: 'daily', run_id: briefing.run_id, context_fingerprint: context.fingerprint,
    counts: { total: 15, p0: 1, p1: 1, p2: 13 }, summary: '摘要无需承担重复的风险明细',
    messages: briefing.emails.map(({ message_id, mail_index, level, subject }) => ({
      message_id, mail_index, level, subject, facts: [`已核事实 ${mail_index}`], interpretation: `研判 ${mail_index}`,
      action_state: mail_index === 25 ? 'unknown' : 'none', knowledge_assessment: { decision: 'not_reusable', reason: '一次性协调' },
      ...(mail_index === 11 ? { risk: '风控材料可能错过审核' } : {}),
      ...(mail_index === 12 ? { risk: '变更可能影响共享服务' } : {}),
      ...(mail_index === 25 ? { risk: '截止前可能触发停机', evidence_gaps: ['值班名单附件尚未核实'] } : {}),
    })),
    connections: [], knowledge_proposals: [], actions: [{
      message_id: source.message_id, description: '审核材料并反馈意见', disposition: 'create', priority: 'high',
      outcome: '形成审核意见', responsibility: { kind: 'perform', evidence_refs: ['mail:11'] },
      evidence_refs: ['mail:11', 'attachment:7'], existing_action: null, deadline: null,
      deadline_sources: [{ date: '2026-08-27', role: 'self_review', ref_id: 'mail:11', applies_to: '审核材料' },
        { date: '2026-08-28', role: 'self_review', ref_id: 'attachment:7', applies_to: '审核材料' }],
    }, {
      message_id: source.message_id, description: '确认附件中的牵头人', disposition: 'needs_evidence', priority: 'high',
      outcome: null, responsibility: null, evidence_refs: [], existing_action: null, deadline: null, deadline_sources: [],
    }],
  };
  return { briefing, analysis, context, evidence };
}

function cardText(envelope) {
  return envelope.card.body.elements.map(element => element.text?.content ?? '').join('\n');
}

test('daily artifacts show material risk for each level and keep late P2 risk visible in the card', () => {
  const input = { ...reportFixture(), dailyWorkflowPresentation: true };
  for (const result of [buildMarkdownArtifact(input).markdown, cardText(buildFeishuEnvelope(input))]) {
    assert.match(result, /风控材料可能错过审核/);
    assert.match(result, /变更可能影响共享服务/);
    assert.match(result, /截止前可能触发停机/);
    assert.match(result, /值班名单附件尚未核实/);
  }
  const card = cardText(buildFeishuEnvelope(input));
  assert.match(card, /其余 1 封/);
  assert.match(card, /变更可能影响共享服务.*已核事实 12.*研判 12/);
});

test('daily artifacts distinguish planned actions from writes and surface conflicting and unknown dates', () => {
  const input = { ...reportFixture(), dailyWorkflowPresentation: true };
  for (const result of [buildMarkdownArtifact(input).markdown, cardText(buildFeishuEnvelope(input))]) {
    assert.match(result, /拟新增待办.*审核材料并反馈意见/);
    assert.doesNotMatch(result, /已创建待办|\[ \]/);
    assert.match(result, /本人执行.*mail:11/);
    assert.match(result, /期限冲突.*2026-08-27/);
    assert.match(result, /2026-08-27.*本人审核.*mail:11/);
    assert.match(result, /2026-08-28.*本人审核.*attachment:7/);
    assert.match(result, /确认附件中的牵头人.*责任待确认.*期限待确认/);
  }
});

test('legacy rendering keeps the existing card and Markdown action presentation', () => {
  const input = reportFixture();
  const markdown = buildMarkdownArtifact(input).markdown;
  const card = cardText(buildFeishuEnvelope(input));
  assert.match(markdown, /- \[ \].*审核材料并反馈意见/);
  assert.match(card, /待办：审核材料并反馈意见/);
  assert.doesNotMatch(card, /拟新增待办|截止前可能触发停机/);
});

test('the card stays within the escaped request byte budget and retains risk across levels and an action', () => {
  const input = reportFixture();
  const { briefing, analysis } = input;
  const mixed = '监控監査확인🧾"\\\u0001'.repeat(100);
  const levels = [...Array(20).fill('P0'), ...Array(12).fill('P1'), ...Array(12).fill('P2')];
  const riskMarkers = new Map([[19, '核心系统超时'], [31, '共享服务告警'], [43, '低优提醒含停机']]);
  const [source] = briefing.emails;
  briefing.emails = levels.map((level, index) => ({ ...source, level, mail_index: 11 + index,
    message_id: index === 0 ? source.message_id : `multilingual-${index}`, subject: `${index} ${mixed}` }));
  briefing.new_count = levels.length;
  briefing.cursor.end_inclusive = briefing.emails.at(-1).mail_index;
  analysis.counts = { total: 44, p0: 20, p1: 12, p2: 12 };
  analysis.messages = briefing.emails.map(({ level, mail_index, message_id, subject }, index) => ({
    level, mail_index, message_id, subject, facts: [mixed], interpretation: mixed, action_state: 'unknown',
    evidence_gaps: [mixed.slice(0, 390)], knowledge_assessment: { decision: 'not_reusable', reason: '合成夹具' },
    ...(riskMarkers.has(index) ? { risk: `${riskMarkers.get(index)} ${mixed}`.slice(0, 990) } : {}),
  }));
  const firstAction = analysis.actions[0];
  analysis.actions = Array.from({ length: 10 }, (_, index) => ({ ...firstAction,
    description: `审核计划 ${index} ${mixed}`, outcome: mixed }));

  const envelope = buildFeishuEnvelope({ ...input, dailyWorkflowPresentation: true });
  const bodyBytes = Buffer.byteLength(JSON.stringify({ content: JSON.stringify(envelope.card) }));
  assert.ok(bodyBytes <= 24000, `escaped request body is ${bodyBytes} bytes`);
  const body = cardText(envelope);
  for (const marker of riskMarkers.values()) assert.ok(body.includes(marker), body);
  assert.match(body, /拟新增待办.*审核计划 0/);
  assert.match(body, /已折叠/);
});
