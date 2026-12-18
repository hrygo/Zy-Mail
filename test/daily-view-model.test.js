import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const home = mkdtempSync(join(tmpdir(), "daily-view-model-test-"));
Object.assign(process.env, { HOME: home, ZYMAIL_HOME: home, XDG_DATA_HOME: home });
after(() => rmSync(home, { recursive: true, force: true }));

const {
  FEISHU_DISCARD_RANK,
  buildDailyReportViewModel,
  computeReportSignals,
  extractPromotedP2Risks,
  feishuActionDiscardRank,
  feishuMessageDiscardRank,
  normalizeConnections,
  normalizeDeadlineDate,
  resolveDeadlineDisplay,
  resolvePresentationVersion,
  sortDailyActions,
} = await import("../src/artifacts/daily-view-model.js");
const {
  DEFAULT_TEMPLATE,
  DEFAULT_TEMPLATE_V1,
  buildFeishuEnvelope,
  buildMarkdownArtifact,
  limitDailyCardV2,
} = await import("../src/artifacts/builders.js");

function v2Fixture() {
  const briefing = JSON.parse(readFileSync(new URL("./fixtures/contracts/briefing-v2.json", import.meta.url), "utf8"));
  briefing.emails.push(
    {
      mail_index: 13,
      message_id: "msg-p2-risk",
      level: "P2",
      subject: "服务器名录|变更通知",
      from: "运维|值班",
      date: "2026-08-27T10:00:00+08:00",
      text: "配置名录变更",
    },
    {
      mail_index: 14,
      message_id: "msg-p2-plain",
      level: "P2",
      subject: "例行周会纪要",
      from: "公共邮箱",
      date: "2026-08-27T11:00:00+08:00",
      text: "常规周会",
    },
  );
  briefing.new_count = briefing.emails.length;
  briefing.cursor.end_inclusive = 14;

  const p0 = briefing.emails[0];
  const p1 = briefing.emails[1];
  const context = { run_id: briefing.run_id, fingerprint: "ctx-v2", tasks: [] };
  const evidence = {
    run_id: briefing.run_id,
    refs: ["mail:11", "mail:12", "attachment:88"].map((ref_id) => ({
      ref_id,
      message_id: ref_id === "mail:12" ? p1.message_id : p0.message_id,
      read_ranges: [{ start: 0, end: 1 }],
    })),
  };

  const analysis = {
    schema_version: 2,
    pipeline: "daily",
    run_id: briefing.run_id,
    context_fingerprint: context.fingerprint,
    counts: { total: 4, p0: 1, p1: 1, p2: 2 },
    summary: "数据安全制度修订与行业技术调研需明日反馈，另有 1 封 P2 存在合规口径风险。",
    messages: [
      {
        message_id: p0.message_id,
        mail_index: p0.mail_index,
        level: "P0",
        subject: p0.subject,
        facts: ["制度修订涉及数据分级细则"],
        interpretation: "需安排同事C牵头排查",
        risk: "存量训练数据尚未分级标注",
        evidence_gaps: ["附件清单 ocr_required"],
        action_state: "required",
        knowledge_assessment: { decision: "not_reusable", reason: "一次性征求意见" },
      },
      {
        message_id: p1.message_id,
        mail_index: p1.mail_index,
        level: "P1",
        subject: p1.subject,
        facts: ["预算评审公开招标"],
        interpretation: "与团队规划相关",
        action_state: "optional",
        knowledge_assessment: { decision: "not_reusable", reason: "项目通报" },
      },
      {
        message_id: "msg-p2-risk",
        mail_index: 13,
        level: "P2",
        subject: "服务器名录|变更通知",
        facts: ["配置名录更新"],
        interpretation: "需核对季度台账",
        risk: "配置名录变更可能影响本季度合规台账",
        action_state: "unknown",
        knowledge_assessment: { decision: "not_reusable", reason: "通知" },
      },
      {
        message_id: "msg-p2-plain",
        mail_index: 14,
        level: "P2",
        subject: "例行周会纪要",
        facts: ["周会记录"],
        interpretation: "与本部门无直接关系",
        action_state: "none",
        knowledge_assessment: { decision: "not_reusable", reason: "纪要" },
      },
    ],
    connections: [
      {
        topic: "数据合规与资源台账",
        description: "多封邮件均涉及集群台账口径",
        mail_indexes: [13, 11],
      },
      { topic: "", description: "", mail_indexes: [] },
    ],
    knowledge_proposals: [],
    actions: [
      {
        message_id: p1.message_id,
        description: "跟进平台预算评审结论",
        disposition: "suggest",
        priority: "normal",
        outcome: null,
        responsibility: null,
        evidence_refs: ["mail:12"],
        existing_action: null,
        deadline: null,
        deadline_sources: [],
      },
      {
        message_id: p0.message_id,
        description: "反馈制度修订意见\n含多行说明",
        disposition: "create",
        priority: "normal",
        outcome: "提交部门修订意见\n附清单",
        responsibility: { kind: "coordinate", evidence_refs: ["mail:11"] },
        evidence_refs: ["mail:11"],
        existing_action: null,
        deadline: "2026-08-29",
        deadline_sources: [{ date: "2026-08-29", role: "department_submit", ref_id: "mail:11", applies_to: "部门意见" }],
      },
      {
        message_id: p0.message_id,
        description: "提交行业技术调研问卷",
        disposition: "create",
        priority: "high",
        outcome: "完成问卷并报送",
        responsibility: { kind: "perform", evidence_refs: ["mail:11"] },
        evidence_refs: ["mail:11", "attachment:88"],
        existing_action: null,
        deadline: null,
        deadline_sources: [
          { date: "2026-08-28", role: "internal_collection", ref_id: "mail:11", applies_to: "部门汇总" },
          { date: "2026-08-30", role: "internal_collection", ref_id: "attachment:88", applies_to: "部门汇总" },
        ],
      },
    ],
  };

  return { briefing, analysis, context, evidence };
}

function cardText(envelope) {
  return envelope.card.body.elements.map((el) => el.text?.content ?? "").join("\n");
}

test("resolvePresentationVersion enforces patrol isolation and rejects non-standard values", () => {
  assert.equal(resolvePresentationVersion({ pipeline: "patrol", presentationVersion: 2, dailyWorkflowPresentation: true }), 0);
  assert.equal(resolvePresentationVersion({ pipeline: "daily", presentationVersion: 2 }), 2);
  assert.equal(resolvePresentationVersion({ pipeline: "daily", presentationVersion: 1 }), 1);
  assert.equal(resolvePresentationVersion({ pipeline: "daily", presentationVersion: undefined, dailyWorkflowPresentation: true }), 1);
  assert.equal(resolvePresentationVersion({ pipeline: "daily", presentationVersion: null, dailyWorkflowPresentation: false }), 0);
  assert.equal(resolvePresentationVersion({ pipeline: "daily", presentationVersion: "2", dailyWorkflowPresentation: false }), 0);
  assert.equal(resolvePresentationVersion({ pipeline: "daily", presentationVersion: 3, dailyWorkflowPresentation: true }), 1);
});

test("normalizeDeadlineDate validates calendar dates and normalizes ISO timestamps to Asia/Shanghai", () => {
  assert.equal(normalizeDeadlineDate("2026-08-28"), "2026-08-28");
  assert.equal(normalizeDeadlineDate("2026-02-30"), null);
  assert.equal(normalizeDeadlineDate("2026-08-27T18:30:00Z"), "2026-08-28");
  assert.equal(normalizeDeadlineDate("周五前"), null);
  assert.equal(normalizeDeadlineDate(null), null);
});

test("sortDailyActions is pure, fixes normal vs medium priority, orders deadlines nulls-last, and preserves original index", () => {
  const levelMap = new Map([["m1", "P0"], ["m2", "P1"]]);
  const raw = [
    { message_id: "m1", disposition: "create", priority: "low", deadline: "2026-08-28", mail_index: 1, index: 0 },
    { message_id: "m1", disposition: "create", priority: "normal", deadline: null, mail_index: 2, index: 1 },
    { message_id: "m1", disposition: "create", priority: "medium", deadline: "2026-08-27", mail_index: 3, index: 2 },
    { message_id: "m1", disposition: "create", priority: "high", deadline: "2026-08-30", mail_index: 4, index: 3 },
  ];
  const snapshot = raw.map((item) => item.index);
  const sorted = sortDailyActions(raw, { levelByMessageId: levelMap });
  assert.deepEqual(raw.map((item) => item.index), snapshot);
  assert.deepEqual(sorted.map((item) => item.index), [3, 2, 1, 0]);
});

test("computeReportSignals, extractPromotedP2Risks, and normalizeConnections handle heterogeneous inputs", () => {
  const { analysis } = v2Fixture();
  const signals = computeReportSignals({ messages: analysis.messages, actions: analysis.actions });
  assert.deepEqual(signals, {
    risk_count: 2,
    action_create_count: 2,
    action_relate_count: 0,
    action_suggest_count: 1,
    action_needs_evidence_count: 0,
    gap_count: 1,
  });

  const promoted = extractPromotedP2Risks(analysis.messages);
  assert.equal(promoted.length, 1);
  assert.equal(promoted[0].mail_index, 13);

  const conns = normalizeConnections(analysis.connections);
  assert.equal(conns.length, 1);
  assert.deepEqual(conns[0].mail_indexes, [11, 13]);
  assert.match(conns[0].summary, /数据合规与资源台账/);

  const conflictDisplay = resolveDeadlineDisplay(analysis.actions[2]);
  assert.equal(conflictDisplay.hasConflict, true);
  assert.deepEqual(conflictDisplay.conflictDates, ["2026-08-28", "2026-08-30"]);
});

test("buildMarkdownArtifact v2 keeps incremental compatible frontmatter, escapes table/tasks, and honors explicit template", () => {
  assert.equal(DEFAULT_TEMPLATE, DEFAULT_TEMPLATE_V1);
  const input = v2Fixture();
  const artifact = buildMarkdownArtifact({ ...input, presentationVersion: 2, batchSeq: 2 });
  assert.ok(artifact);
  const md = artifact.markdown;

  // Incremental compatible frontmatter
  assert.match(md, /^template_version: 2$/m);
  assert.match(md, /^pipeline: daily$/m);
  assert.match(md, /^batch_seq: 2$/m);
  assert.match(md, /^source: local-db$/m);
  assert.match(md, /^index_start: 10$/m);
  assert.match(md, /^index_end: 14$/m);
  assert.match(md, /^email_ids: \[11, 12, 13, 14\]$/m);
  assert.match(md, /^risk_count: 2$/m);
  assert.match(md, /^action_count: 3$/m);
  assert.match(md, /^gap_count: 1$/m);

  // Tasks single-line escaping & priority icons
  assert.match(md, /- \[ \] ⏫ 提交行业技术调研问卷 — 邮件 #11.*期限冲突，建议先按 2026-08-28 准备并确认/);
  assert.match(md, /- \[ \] 🔼 反馈制度修订意见 含多行说明 📅 2026-08-29 — 邮件 #11/);

  // Connections & P2 table escaping
  assert.match(md, /## 🔗 跨信关联/);
  assert.match(md, /服务器名录\\\|变更通知/);
  assert.match(md, /运维\\\|值班/);
  assert.match(md, /⚠️ 风险：配置名录变更可能影响本季度合规台账/);

  // Explicit template parameter takes precedence over version default
  const custom = buildMarkdownArtifact({
    ...input,
    presentationVersion: 2,
    template: "CUSTOM {{RUN_ID}} {{BATCH_SEQ}}",
    batchSeq: 3,
  });
  assert.equal(custom.markdown, `CUSTOM ${input.briefing.run_id} 3\n`);
});

test("buildFeishuEnvelope v2 puts actions and promoted P2 risk first, formats batchSeq, and isolates patrol", () => {
  const input = v2Fixture();
  const envelope = buildFeishuEnvelope({ ...input, presentationVersion: 2, batchSeq: 2 });
  assert.ok(envelope);
  assert.equal(envelope.card.header.title.content, "📬 邮件日报");
  assert.equal(envelope.card.header.subtitle.content, "2026-08-27 · 第 2 批 · 共 4 封");

  const body = cardText(envelope);
  assert.match(body, /⚠️ 风险 2 · 📌 拟建待办 2 · 🔍 缺口 1/);
  const actionPos = body.indexOf("📌 行动与风险置顶");
  const p0Pos = body.indexOf("🔴 P0 优先处理");
  const connPos = body.indexOf("🔗 跨信关联");
  assert.ok(actionPos > 0 && actionPos < p0Pos && p0Pos < connPos, body);
  assert.match(body, /⚠️ 风险提级（P2 · 邮件 13）/);
  assert.match(body, /本机 WebUI 晨报/);
  assert.match(body, /run: `compat-daily-2026-08-27`/);

  // Patrol stays on legacy rendering even if presentationVersion: 2 is passed
  const patrolBriefing = JSON.parse(readFileSync(new URL("./fixtures/contracts/briefing-v2.json", import.meta.url), "utf8"));
  patrolBriefing.pipeline = "patrol";
  const patrolAnalysis = {
    schema_version: 1,
    pipeline: "patrol",
    run_id: patrolBriefing.run_id,
    counts: { total: 2, p0: 1, p1: 1, p2: 0 },
    summary: "巡逻摘要",
    messages: patrolBriefing.emails.map((email) => ({
      message_id: email.message_id,
      facts: ["事实"],
      interpretation: "研判",
      action_state: "none",
    })),
    connections: [],
    actions: [],
  };
  const patrolEnvelope = buildFeishuEnvelope({ briefing: patrolBriefing, analysis: patrolAnalysis, presentationVersion: 2 });
  assert.equal(patrolEnvelope.card.header.title.content, "📬 邮件巡逻");
});

test("buildFeishuEnvelope v2 obeys 24KB UTF-8 budget with 3-stage folding and preserves top risk", () => {
  const input = v2Fixture();
  const { briefing, analysis } = input;
  const mixed = '监控監査확인🧾"\\'.repeat(120);
  const [p0Source] = briefing.emails;
  const levels = [...Array(15).fill("P0"), ...Array(10).fill("P1"), ...Array(10).fill("P2")];
  briefing.emails = levels.map((level, idx) => ({
    ...p0Source,
    level,
    mail_index: 11 + idx,
    message_id: idx === 0 ? p0Source.message_id : `heavy-${idx}`,
    subject: `${idx} ${mixed}`,
  }));
  briefing.new_count = briefing.emails.length;
  briefing.cursor.end_inclusive = briefing.emails.at(-1).mail_index;
  analysis.counts = { total: 35, p0: 15, p1: 10, p2: 10 };
  analysis.summary = mixed.repeat(2);
  analysis.messages = briefing.emails.map(({ level, mail_index, message_id, subject }, idx) => ({
    level,
    mail_index,
    message_id,
    subject,
    facts: [mixed],
    interpretation: mixed,
    action_state: "unknown",
    evidence_gaps: [mixed.slice(0, 350)],
    knowledge_assessment: { decision: "not_reusable", reason: "合成夹具" },
    ...(idx === 0 ? { risk: `核心P0风险 ${mixed}`.slice(0, 900) } : {}),
    ...(idx === 34 ? { risk: `末尾P2停机风险 ${mixed}`.slice(0, 900) } : {}),
  }));
  const baseAction = analysis.actions[2];
  analysis.actions = Array.from({ length: 8 }, (_, idx) => ({
    ...baseAction,
    description: `紧急问卷 ${idx} ${mixed}`,
    outcome: mixed,
  }));

  const envelope = buildFeishuEnvelope({ ...input, presentationVersion: 2 });
  const bytes = Buffer.byteLength(JSON.stringify({ content: JSON.stringify(envelope.card) }), "utf8");
  assert.ok(bytes <= 24_000, `escaped card body is ${bytes} bytes`);
  const body = cardText(envelope);
  assert.match(body, /核心P0风险/);
  assert.match(body, /末尾P2停机风险/);
  assert.match(body, /已折叠|见本机 WebUI 晨报/);
});

test("buildDailyReportViewModel returns null on empty window", () => {
  const { briefing, analysis } = v2Fixture();
  briefing.emails = [];
  assert.equal(buildDailyReportViewModel({ briefing, analysis }), null);
});

test("resolveDeadlineDisplay scopes conflict detection to a single action and matching (role, applies_to)", () => {
  const sameScopeConflict = resolveDeadlineDisplay({
    deadline: null,
    deadline_sources: [
      { date: "2026-08-28", role: "internal_collection", applies_to: "部门汇总", ref_id: "mail:11" },
      { date: "2026-08-30", role: "internal_collection", applies_to: "部门汇总", ref_id: "attachment:88" },
    ],
  });
  assert.equal(sameScopeConflict.hasConflict, true);
  assert.deepEqual(sameScopeConflict.conflictDates, ["2026-08-28", "2026-08-30"]);
  assert.match(sameScopeConflict.summary, /^期限冲突，建议先按 2026-08-28 准备并确认/);

  const differentScopeNoConflict = resolveDeadlineDisplay({
    deadline: null,
    deadline_sources: [
      { date: "2026-08-28", role: "internal_collection", applies_to: "部门汇总", ref_id: "mail:11" },
      { date: "2026-08-30", role: "internal_collection", applies_to: "全行汇总", ref_id: "attachment:88" },
    ],
  });
  assert.equal(differentScopeNoConflict.hasConflict, false);
  assert.deepEqual(differentScopeNoConflict.conflictDates, []);

  // Two separate actions sharing (role, applies_to) with different dates must not cross-conflict
  const input = v2Fixture();
  const base = input.analysis.actions[1];
  input.analysis.actions = [
    {
      ...base,
      description: "行动 A",
      deadline: null,
      deadline_sources: [{ date: "2026-08-28", role: "internal_collection", applies_to: "部门汇总", ref_id: "mail:11" }],
    },
    {
      ...base,
      description: "行动 B",
      deadline: null,
      deadline_sources: [{ date: "2026-08-30", role: "internal_collection", applies_to: "部门汇总", ref_id: "mail:11" }],
    },
  ];
  const vm = buildDailyReportViewModel(input);
  assert.equal(vm.actions.sorted[0].deadline_info.hasConflict, false);
  assert.equal(vm.actions.sorted[1].deadline_info.hasConflict, false);
});

test("extractPromotedP2Risks promotes only non-empty string risk without double-counting P2 or signals", () => {
  const input = v2Fixture();
  const extraP2 = [
    { mail_index: 15, message_id: "msg-p2-empty", level: "P2", subject: "空串风险", risk: "" },
    { mail_index: 16, message_id: "msg-p2-blank", level: "P2", subject: "空白风险", risk: "   \t  " },
    { mail_index: 17, message_id: "msg-p2-null", level: "P2", subject: "空值风险", risk: null },
    { mail_index: 18, message_id: "msg-p2-num", level: "P2", subject: "非字串风险", risk: 42 },
  ];
  for (const item of extraP2) {
    input.briefing.emails.push({
      mail_index: item.mail_index,
      message_id: item.message_id,
      level: "P2",
      subject: item.subject,
      from: "noreply@example.test",
      date: "2026-08-27T12:00:00+08:00",
      text: "body",
    });
    input.analysis.messages.push({
      message_id: item.message_id,
      mail_index: item.mail_index,
      level: "P2",
      subject: item.subject,
      facts: ["fact"],
      interpretation: "interp",
      risk: item.risk,
      action_state: "none",
      knowledge_assessment: { decision: "not_reusable", reason: "test" },
    });
  }
  input.briefing.new_count = input.briefing.emails.length;
  input.briefing.cursor.end_inclusive = 18;
  input.analysis.counts = { total: 8, p0: 1, p1: 1, p2: 6 };

  const promoted = extractPromotedP2Risks(input.analysis.messages);
  assert.deepEqual(promoted.map((item) => item.mail_index), [13]);

  const vm = buildDailyReportViewModel(input);
  assert.equal(vm.promoted_p2_risks.length, 1);
  assert.equal(vm.meta.counts.p2, 6);
  assert.equal(vm.groups.P2.length, 6);
  // 1 P0 risk + 1 P2 promoted risk = 2 (no double-counting in signals)
  assert.equal(vm.meta.signals.risk_count, 2);
  assert.deepEqual(vm.urgent_radar.map((item) => [item.mail_index, item.promoted_from_p2]), [[11, false], [13, true]]);
});

test("FEISHU_DISCARD_RANK matches all 13 exact tiers and maps actions/messages accurately", () => {
  assert.deepEqual(FEISHU_DISCARD_RANK, {
    ACTION_CONFLICT_CREATE: 0,
    P0_RISK: 3,
    ACTION_HIGH_CREATE_RELATE: 5,
    ACTION_P2_PROMOTED_RISK: 8,
    P0_GAP_OR_UNKNOWN: 12,
    ACTION_OTHER_CREATE_RELATE: 15,
    P0_NORMAL: 20,
    P1_GAP_OR_UNKNOWN: 25,
    P2_GAP_OR_UNKNOWN: 30,
    ACTION_SUGGEST_OR_NEEDS_EVIDENCE: 35,
    P1_NORMAL: 40,
    CONNECTION: 50,
    P2_NORMAL: 60,
  });

  assert.equal(feishuActionDiscardRank({ disposition: "create", priority: "low" }, { hasConflict: true }), 0);
  assert.equal(feishuActionDiscardRank({ disposition: "create", priority: "high" }, { hasConflict: false }), 5);
  assert.equal(feishuActionDiscardRank({ disposition: "relate", priority: "high" }, { hasConflict: false }), 5);
  assert.equal(feishuActionDiscardRank({ disposition: "create", priority: "normal" }, { hasConflict: false }), 15);
  assert.equal(feishuActionDiscardRank({ disposition: "relate", priority: "low" }, { hasConflict: false }), 15);
  assert.equal(feishuActionDiscardRank({ disposition: "suggest", priority: "high" }, { hasConflict: false }), 35);
  assert.equal(feishuActionDiscardRank({ disposition: "needs_evidence", priority: "high" }, { hasConflict: false }), 35);

  assert.equal(feishuMessageDiscardRank("P0", { risk: "r" }), 3);
  assert.equal(feishuMessageDiscardRank("P0", { evidence_gaps: ["g"] }), 12);
  assert.equal(feishuMessageDiscardRank("P0", { action_state: "unknown" }), 12);
  assert.equal(feishuMessageDiscardRank("P0", { action_state: "none" }), 20);
  assert.equal(feishuMessageDiscardRank("P1", { evidence_gaps: ["g"] }), 25);
  assert.equal(feishuMessageDiscardRank("P1", { action_state: "none" }), 40);
  assert.equal(feishuMessageDiscardRank("P2", { action_state: "unknown" }), 30);
  assert.equal(feishuMessageDiscardRank("P2", { action_state: "none" }), 60);
});

function makeSyntheticCardSections(specs) {
  const headlineElement = { tag: "div", text: { tag: "lark_md", content: "初始摘要" } };
  const elements = [
    { tag: "div", text: { tag: "lark_md", content: "📊 统计" } },
    headlineElement,
  ];
  const sections = specs.map((spec, sectionIndex) => {
    const textNode = { tag: "lark_md", content: "" };
    const divElement = { tag: "div", text: textNode };
    const section = {
      sectionIndex,
      heading: spec.heading,
      rows: spec.rows,
      visible: spec.rows.length,
      folded: spec.folded ?? ((visible) => (spec.rows.length > visible ? `…已折叠 ${spec.rows.length - visible}` : "")),
      discardRank: (idx) => spec.ranks[idx] ?? 60,
      droppableRank: spec.droppableRank,
      text: textNode,
      divElement,
    };
    const lines = [section.heading, ...section.rows];
    const fold = section.folded(section.visible);
    if (fold) lines.push(fold);
    textNode.content = lines.join("\n");
    elements.push({ tag: "hr" }, divElement);
    return section;
  });
  const card = { schema: "2.0", header: { title: { content: "📬 邮件日报", tag: "plain_text" } }, body: { elements } };
  return { card, sections, headlineElement };
}

test("limitDailyCardV2 Stage A keeps >=1 row per section and Stage B/tie-breaker drop in reverse section order", () => {
  // Stage A: keep at least 1 row per section while folding high-discard rows below 24_000 bytes
  const stageAChunk = "测".repeat(1300); // ~3.9 KB per row; 8 rows ≈ 31.2 KB -> folds down without emptying either section
  const stageA = makeSyntheticCardSections([
    { heading: "**S0**", rows: [`s0-0 ${stageAChunk}`, `s0-1 ${stageAChunk}`, `s0-2 ${stageAChunk}`, `s0-3 ${stageAChunk}`], ranks: [10, 20, 30, 40] },
    { heading: "**S1**", rows: [`s1-0 ${stageAChunk}`, `s1-1 ${stageAChunk}`, `s1-2 ${stageAChunk}`, `s1-3 ${stageAChunk}`], ranks: [10, 20, 30, 40] },
  ]);
  limitDailyCardV2(stageA.card, stageA.sections, stageA.headlineElement);
  assert.equal(stageA.sections[0].visible >= 1, true);
  assert.equal(stageA.sections[1].visible >= 1, true);
  assert.equal(stageA.sections[0].visible + stageA.sections[1].visible < 8, true);
  assert.equal(Buffer.byteLength(JSON.stringify({ content: JSON.stringify(stageA.card) }), "utf8") <= 24_000, true);

  // Explicit tie-breaker check where removing 1 row drops below 24_000 bytes
  const halfChunk = "测".repeat(2100); // ~6.3 KB per row -> 4 rows ≈ 25.2 KB, 3 rows ≈ 18.9 KB
  const tie = makeSyntheticCardSections([
    { heading: "**早区**", rows: [`a0 ${halfChunk}`, `a1 ${halfChunk}`], ranks: [10, 40] },
    { heading: "**晚区**", rows: [`b0 ${halfChunk}`, `b1 ${halfChunk}`], ranks: [10, 40] },
  ]);
  limitDailyCardV2(tie.card, tie.sections, tie.headlineElement);
  assert.equal(tie.sections[0].visible, 2);
  assert.equal(tie.sections[1].visible, 1);
  assert.match(tie.sections[1].text.content, /…已折叠 1/);

  // Stage B: 1 row per section still > 24_000, low-rank section drops to visible=0 while retaining heading + fold summary
  const bigRow = "风险".repeat(3100); // ~18.6 KB -> 2 rows > 24 KB, 1 row < 24 KB
  const stageB = makeSyntheticCardSections([
    { heading: "**🔴 P0 优先处理 (1)**", rows: [`p0 ${bigRow}`], ranks: [3] },
    {
      heading: "**⚪ P2 仅供知悉 (2)**",
      rows: [`p2 ${bigRow}`],
      ranks: [60],
      droppableRank: 60,
      folded: (visible) => (visible === 0 ? "…其余 2 封已折叠，另有 1 封含风险或证据缺口，详见本机 WebUI 晨报" : ""),
    },
  ]);
  limitDailyCardV2(stageB.card, stageB.sections, stageB.headlineElement);
  assert.equal(stageB.sections[0].visible, 1);
  assert.equal(stageB.sections[1].visible, 0);
  assert.match(stageB.sections[1].text.content, /^\*\*⚪ P2 仅供知悉 \(2\)\*\*\n…其余 2 封已折叠，另有 1 封含风险或证据缺口/);
});

test("limitDailyCardV2 Stage C truncates headline by code points, drops empty sections in P2->Conn->P1 order, and throws on unrecoverable overflow", () => {
  // 1) Headline truncated to 120 Unicode code points + "…" when all visible===0 still > 24_000
  const emojiHeadline = "🚀中".repeat(150); // 300 code points
  const pad = "占".repeat(7650); // ~22,950 UTF-8 bytes
  const headOnly = makeSyntheticCardSections([
    { heading: pad, rows: ["r0"], ranks: [3] },
  ]);
  headOnly.sections[0].visible = 0;
  headOnly.sections[0].text.content = pad;
  headOnly.headlineElement.text.content = emojiHeadline;
  limitDailyCardV2(headOnly.card, headOnly.sections, headOnly.headlineElement);
  const truncatedChars = Array.from(headOnly.headlineElement.text.content);
  assert.equal(truncatedChars.length, 121);
  assert.equal(truncatedChars.at(-1), "…");

  // 2) Droppable sections removed in exact order P2 (60) -> Connection (50) -> P1 (40) along with preceding <hr>
  const block2k = "块".repeat(670); // ~2 KB
  const p0Keep = "核".repeat(6600); // ~19.8 KB
  const dropOrder = makeSyntheticCardSections([
    { heading: p0Keep, rows: ["p0"], ranks: [3] },
    { heading: `P1 ${block2k}`, rows: ["p1"], ranks: [40], droppableRank: 40 },
    { heading: `CONN ${block2k}`, rows: ["conn"], ranks: [50], droppableRank: 50 },
    { heading: `P2 ${block2k}`, rows: ["p2"], ranks: [60], droppableRank: 60 },
  ]);
  for (const s of dropOrder.sections) {
    s.visible = 0;
    s.text.content = s.heading;
  }
  limitDailyCardV2(dropOrder.card, dropOrder.sections, dropOrder.headlineElement);
  const remainingText = dropOrder.card.body.elements.map((el) => el.text?.content ?? "").join("\n");
  // P2 (2 KB) + CONN (2 KB) dropped first -> remaining ~22 KB (P0 + P1 retained); verify no orphaned consecutive <hr>
  assert.doesNotMatch(remainingText, /^P2 /m);
  assert.doesNotMatch(remainingText, /^CONN /m);
  assert.match(remainingText, /^P1 /m);
  for (let i = 1; i < dropOrder.card.body.elements.length; i += 1) {
    assert.ok(!(dropOrder.card.body.elements[i].tag === "hr" && dropOrder.card.body.elements[i - 1].tag === "hr"));
  }

  // 3) Unrecoverable overflow throws exact budget error
  const huge = makeSyntheticCardSections([
    { heading: "超".repeat(9000), rows: ["r"], ranks: [3] },
  ]);
  assert.throws(
    () => limitDailyCardV2(huge.card, huge.sections, huge.headlineElement),
    /Daily card metadata exceeds the Feishu request budget/,
  );
});

test("buildFeishuEnvelope rejects missing or empty briefing.run_id via briefing-v2 contract", () => {
  const input = v2Fixture();
  input.briefing.run_id = "";
  assert.throws(
    () => buildFeishuEnvelope({ ...input, presentationVersion: 2, batchSeq: 1 }),
    (err) => err?.code === "CONTRACT_VALIDATION_FAILED",
  );

  delete input.briefing.run_id;
  assert.throws(
    () => buildFeishuEnvelope({ ...input, presentationVersion: 2, batchSeq: 1 }),
    (err) => err?.code === "CONTRACT_VALIDATION_FAILED",
  );
});

test("buildFeishuEnvelope v2 sanitizes headline before code-point truncation without splitting surrogate pairs", () => {
  const input = v2Fixture();
  input.analysis.summary = `# 中${"🚀".repeat(300)}`;
  const envelope = buildFeishuEnvelope({ ...input, presentationVersion: 2 });
  const content = envelope.card.body.elements[1].text.content;
  assert.doesNotMatch(content, /^# /);
  assert.equal(Array.from(content).length, 301);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(content), false);
});

test("buildMarkdownArtifact v2 truncates headline by code points without splitting surrogate pairs", () => {
  const input = v2Fixture();
  input.analysis.summary = `中${"🚀".repeat(250)}`;
  const artifact = buildMarkdownArtifact({ ...input, presentationVersion: 2 });
  const summaryLine = artifact.markdown.split("\n").find((line) => line.startsWith("> [!summary] "));
  assert.ok(summaryLine, "expected v2 summary callout line");
  const headline = summaryLine.split("— ").slice(1).join("— ");
  assert.equal(headline.startsWith("中"), true);
  assert.equal(headline.endsWith("…"), true);
  assert.equal(Array.from(headline).length, 241);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(headline), false);
});
