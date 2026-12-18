import { hashCanonical } from '../workspace/canonical.js';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";

import { assertContract, validateAnalysisAgainstBriefing } from "../contracts/index.js";
import { replacePath } from "../install/atomic.js";
import { briefingCounts, briefingEmailMap } from "./briefing.js";
import {
  FEISHU_DISCARD_RANK,
  attentionRank,
  buildDailyReportViewModel,
  dailyMessageFlags,
  feishuActionDiscardRank,
  feishuMessageDiscardRank,
  resolveDeadlineDisplay,
  resolvePresentationVersion,
} from "./daily-view-model.js";

export const DEFAULT_TEMPLATE_V1 = readFileSync(new URL("../../templates/email-digest.md", import.meta.url), "utf8");
export const DEFAULT_TEMPLATE_V2 = readFileSync(new URL("../../templates/email-digest-v2.md", import.meta.url), "utf8");
export const DEFAULT_TEMPLATE = DEFAULT_TEMPLATE_V1;

function atomicWrite(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temporary, content, "utf8");
    replacePath(temporary, path, { platform: process.platform });
  } finally {
    try { unlinkSync(temporary); } catch {}
  }
  return path;
}

export function atomicWriteText(path, content) {
  if (typeof content !== "string") throw new TypeError("atomicWriteText content must be a string");
  return atomicWrite(path, content);
}

export function atomicWriteJson(path, value) {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  return atomicWrite(path, content);
}

function text(value, max = 500) {
  return String(value ?? "")
    .replace(/[\0\r\n]+/g, " ")
    .replace(/(?:Bearer\s+|password|passwd|secret|cookie|sid|authorization)\s*[:=]?\s*[^\s,;]+/gi, "[redacted]")
    .trim()
    .slice(0, max);
}

function markdownText(value, max = 500) {
  return text(value, max).replace(/<!--|-->/g, "").replace(/```/g, "'''");
}

function markdownTableCell(value, max = 200) {
  return markdownText(value, max).replace(/\|/g, "\\|");
}

function larkText(value, max = 500) {
  return markdownText(value, max)
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^[-*_]{3,}\s*$/gm, "━━━━━━━━━━━━━━━━━━");
}

function truncateCodePoints(value, maxChars) {
  const chars = Array.from(String(value ?? ""));
  if (chars.length <= maxChars) return chars.join("");
  return `${chars.slice(0, maxChars).join("")}…`;
}

function dateFromBriefing(briefing) {
  const candidate = briefing.meta?.date || briefing.generated_at?.slice(0, 10) || briefing.emails[0]?.date?.slice(0, 10) || "1970-01-01";
  return /^\d{4}-\d{2}-\d{2}$/.test(candidate) ? candidate : "1970-01-01";
}

function safeTitle(briefing, analysis) {
  const first = briefing.emails.find((email) => email.level === "P0")
    || briefing.emails.find((email) => email.level === "P1")
    || briefing.emails[0];
  const message = analysis.messages.find((item) => item.message_id === first?.message_id);
  const source = message?.interpretation || first?.subject || "邮件摘要";
  return text(source, 50)
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    || "邮件摘要";
}

function renderMessage(email, message, dailyPresentation) {
  const lines = [
    `### ${markdownText(email.subject || "(无主题)", 120)}`,
    `- **发件人**: ${markdownText(email.from || "未知", 180)}`,
  ];
  if (email.date) lines.push(`- **日期**: ${markdownText(email.date, 40)}`);
  if (dailyPresentation) {
    lines.push(`- **邮件** ${email.mail_index}`);
    lines.push(...dailyMessageFlags(message, markdownText));
  }
  for (const fact of message?.facts || []) lines.push(`\n${markdownText(fact, 500)}`);
  if (message?.interpretation) lines.push(`\n> [!note] 解读\n> ${markdownText(message.interpretation, 500)}`);
  return lines.join("\n");
}

function replaceTemplate(template, values) {
  return String(template).replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, key) => values[key] ?? "");
}

function priorityIconV2(priority) {
  if (priority === "high") return "⏫ ";
  if (priority === "normal" || priority === "medium") return "🔼 ";
  return "";
}

function renderMarkdownV2Action(action) {
  const deadlineInfo = action.deadline_info ?? resolveDeadlineDisplay(action, { format: markdownText });
  const { responsibility, evidence_refs: evidenceRefs = [], outcome, existing_action: existingAction } = action;
  const responsibilityRefs = evidenceRefs.filter((ref) => responsibility?.evidence_refs?.includes(ref));
  const responsibilityText = responsibilityRefs.length
    ? `本人${responsibility.kind === "perform" ? "执行" : "协调"}（依据：${responsibilityRefs.join("、")}）`
    : "责任待确认";
  const furtherRefs = evidenceRefs.filter((ref) => !responsibilityRefs.includes(ref));

  if (action.disposition === "create") {
    const icon = priorityIconV2(action.priority);
    const deadlineTag = deadlineInfo.deadline ? ` 📅 ${deadlineInfo.deadline}` : "";
    const meta = [`邮件 #${action.mail_index}`, responsibilityText];
    if (!deadlineInfo.deadline) meta.push(deadlineInfo.summary);
    if (outcome) meta.push(`成果：${markdownText(outcome, 300)}`);
    if (furtherRefs.length) meta.push(`其他依据：${furtherRefs.join("、")}`);
    return `- [ ] ${icon}${markdownText(action.description, 300)}${deadlineTag} — ${meta.join(" · ")}`;
  }

  const label = actionDisposition(action);
  const details = [
    `邮件 #${action.mail_index}`,
    responsibilityText,
    deadlineInfo.summary,
  ];
  if (outcome) details.push(`成果：${markdownText(outcome, 300)}`);
  if (existingAction) details.push(`已有待办 #${existingAction.action_id}（版本 ${existingAction.version}）`);
  return `- **${label}**：${markdownText(action.description, 300)}（${details.join(" · ")}）`;
}

function renderMarkdownV2Message(item, level) {
  const lines = [
    `### ${markdownText(item.subject || "(无主题)", 120)}（邮件 #${item.mail_index}）`,
    `- **发件人**：${markdownText(item.from || "未知", 180)}${item.date ? ` ｜ **日期**：${markdownText(item.date, 40)}` : ""}`,
  ];
  const facts = Array.isArray(item.facts) ? item.facts : [];
  if (level === "P0") {
    for (const fact of facts) lines.push(`- **事实**：${markdownText(fact, 500)}`);
    if (item.interpretation) lines.push(`\n> [!note] 解读与下一步\n> ${markdownText(item.interpretation, 500)}`);
  } else {
    if (facts[0]) lines.push(`- **事实**：${markdownText(facts[0], 500)}`);
    if (item.interpretation) lines.push(`\n> [!tip] 解读\n> ${markdownText(item.interpretation, 500)}`);
  }
  if (typeof item.risk === "string" && item.risk.trim()) {
    lines.push(`\n> [!danger] 风险提示\n> ${markdownText(item.risk, 1000)}`);
  }
  if (Array.isArray(item.evidence_gaps) && item.evidence_gaps.length > 0) {
    lines.push(`\n> [!warning] 证据缺口\n> ${item.evidence_gaps.map((gap) => markdownText(gap, 400)).join("；")}`);
  }
  return lines.join("\n");
}

function buildMarkdownV2({ briefing, analysis, context, evidence, template, batchSeq }) {
  const viewModel = buildDailyReportViewModel({ briefing, analysis, context, evidence, batchSeq });
  if (!viewModel) return null;
  const { meta, headline, actions, groups, connections } = viewModel;
  const { counts, signals } = meta;

  const actionsSection = actions.sorted.length > 0
    ? ["## 📌 行动与待核实", ...actions.sorted.map(renderMarkdownV2Action), ""].join("\n")
    : "";

  const p0Section = groups.P0.length > 0
    ? `## 🔴 P0 优先处理\n\n${groups.P0.map((item) => renderMarkdownV2Message(item, "P0")).join("\n\n")}`
    : "";

  const p1Section = groups.P1.length > 0
    ? `## 🟡 P1 值得关注\n\n${groups.P1.map((item) => renderMarkdownV2Message(item, "P1")).join("\n\n")}`
    : "";

  const connectionsSection = connections.length > 0
    ? [
      "## 🔗 跨信关联",
      ...connections.map((conn) => {
        const refs = conn.mail_indexes.length > 0 ? `（邮件 ${conn.mail_indexes.map((id) => `#${id}`).join("、")}）` : "";
        return `- ${markdownText(conn.summary, 400)}${refs}`;
      }),
      "",
    ].join("\n")
    : "";

  const p2Section = groups.P2.length > 0
    ? [
      `## ⚪ P2 仅供知悉（${groups.P2.length} 封）`,
      "",
      "| # | 邮件 | 主题 | 发件人 | 简评 / 风险标记 |",
      "|---|---|---|---|---|",
      ...groups.P2.map((item, idx) => {
        const hasRisk = typeof item.risk === "string" && item.risk.trim().length > 0;
        const note = hasRisk
          ? `⚠️ 风险：${item.risk.trim()}${item.interpretation ? ` · ${item.interpretation}` : ""}`
          : (item.interpretation || item.facts?.[0] || "");
        return `| ${idx + 1} | #${item.mail_index} | ${markdownTableCell(item.subject, 100)} | ${markdownTableCell(item.from, 80)} | ${markdownTableCell(note, 180)} |`;
      }),
    ].join("\n")
    : "";

  const activeTemplate = template != null ? template : DEFAULT_TEMPLATE_V2;
  const v2Headline = truncateCodePoints(markdownText(headline, Number.MAX_SAFE_INTEGER), 240);
  const values = {
    DATE: meta.report_date,
    RUN_ID: meta.run_id,
    BATCH_SEQ: meta.batch_seq,
    INDEX_START: meta.cursor.start_exclusive,
    INDEX_END: meta.cursor.end_inclusive,
    EMAIL_IDS: briefing.emails.map((email) => email.mail_index).join(", "),
    TOTAL: counts.total,
    P0: counts.p0,
    P1: counts.p1,
    P2: counts.p2,
    RISK_COUNT: signals.risk_count,
    ACTION_COUNT: actions.sorted.length,
    GAP_COUNT: signals.gap_count,
    DEPTH: counts.total <= 3 ? "DEEP" : "ADAPTIVE",
    HEADLINE: v2Headline,
    SUMMARY_TITLE: v2Headline,
    ACTIONS_SECTION: actionsSection,
    P0_SECTION: p0Section,
    P1_SECTION: p1Section,
    CONNECTIONS_SECTION: connectionsSection,
    P2_SECTION: p2Section,
  };
  const markdown = replaceTemplate(activeTemplate, values).replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  return {
    run_id: briefing.run_id,
    pipeline: briefing.pipeline,
    date: meta.report_date,
    filename: `${meta.report_date.replaceAll("-", "")}-${safeTitle(briefing, analysis)}.md`,
    pathSafeTitle: safeTitle(briefing, analysis),
    counts,
    markdown,
  };
}

export function buildMarkdownArtifact({
  briefing,
  analysis,
  context,
  evidence,
  template = undefined,
  dailyWorkflowPresentation = false,
  presentationVersion,
  batchSeq = 1,
} = {}) {
  validateAnalysisAgainstBriefing(analysis, briefing, { context, evidence });
  if (briefing.emails.length === 0) return null;

  const resolvedVersion = resolvePresentationVersion({
    pipeline: briefing.pipeline,
    dailyWorkflowPresentation,
    presentationVersion,
  });

  if (resolvedVersion === 2 && analysis.schema_version === 2) {
    return buildMarkdownV2({ briefing, analysis, context, evidence, template, batchSeq });
  }

  const dailyPresentation = resolvedVersion === 1 && briefing.pipeline === 'daily' && analysis.schema_version === 2;
  const counts = briefingCounts(briefing);
  const messages = new Map(analysis.messages.map((message) => [message.message_id, message]));
  const groups = { P0: [], P1: [], P2: [] };
  for (const email of briefing.emails) {
    const message = messages.get(email.message_id);
    groups[email.level].push(dailyPresentation && email.level === 'P2'
      ? `- **${markdownText(email.subject, 120)}**（邮件 ${email.mail_index}） · ${
        [...dailyMessageFlags(message, markdownText), markdownText(message.interpretation, 300)].join(' · ')}`
      : renderMessage(email, message, dailyPresentation));
  }
  const admitted = analysis.actions.filter(a => analysis.schema_version === 1 || a.disposition === 'create');
  const explanations = analysis.schema_version === 2 ? analysis.actions.filter(a => a.disposition !== 'create') : [];
  const actions = dailyPresentation && analysis.actions.length > 0
    ? ['## 行动与待核实事项', ...analysis.actions.map(action => `- ${renderDailyAction(action, messages.get(action.message_id).mail_index)}`), ''].join('\n')
    : admitted.length > 0 || explanations.length > 0
      ? ["## 需要你做的", ...admitted.map((action) => `- [ ] ${action.priority === "high" ? "⏫" : "🔼"} ${markdownText(action.description, 300)}${action.deadline ? ` — 截止${action.deadline}` : ""}`),
        ...explanations.map(a => `- ${actionDisposition(a)}：${markdownText(a.description, 300)}`), ""].join("\n")
      : "";
  const p0 = groups.P0.length ? `## 🔴 P0\n\n${groups.P0.join("\n\n")}` : "";
  const p1 = groups.P1.length ? `## 🟡 P1\n\n${groups.P1.join("\n\n")}` : "";
  const p2 = !groups.P2.length ? '' : dailyPresentation ? `## ⚪ P2\n\n${groups.P2.join('\n')}`
    : `## ⚪ P2\n\n| # | 主题 | 发件人 |\n|---|---|---|\n${groups.P2.map((entry, index) => {
      const email = briefing.emails.filter((item) => item.level === "P2")[index];
      return `| ${index + 1} | ${markdownText(email.subject, 100)} | ${markdownText(email.from, 100)} |`;
    }).join("\n")}`;
  const date = dateFromBriefing(briefing);
  const values = {
    DATE: date,
    RUN_ID: briefing.run_id,
    INDEX_START: briefing.cursor.start_exclusive,
    INDEX_END: briefing.cursor.end_inclusive,
    EMAIL_IDS: briefing.emails.map((email) => email.mail_index).join(", "),
    TOTAL: counts.total,
    P0: counts.p0,
    P1: counts.p1,
    P2: counts.p2,
    DEPTH: counts.total <= 3 ? "DEEP" : "ADAPTIVE",
    SUMMARY_TITLE: markdownText(analysis.summary, 200),
    ACTIONS_SECTION: actions,
    P0_SECTION: p0,
    P1_SECTION: p1,
    P2_SECTION: p2,
  };
  const activeTemplate = template != null ? template : DEFAULT_TEMPLATE_V1;
  const markdown = replaceTemplate(activeTemplate, values).replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  return {
    run_id: briefing.run_id,
    pipeline: briefing.pipeline,
    date,
    filename: `${date.replaceAll("-", "")}-${safeTitle(briefing, analysis)}.md`,
    pathSafeTitle: safeTitle(briefing, analysis),
    counts,
    markdown,
  };
}

function cardMode(count) {
  if (count <= 3) return "MICRO";
  if (count <= 10) return "LIGHT";
  if (count <= 30) return "STANDARD";
  return "HEAVY";
}

function cardColor(counts) {
  return counts.p0 > 3 ? "red" : counts.p0 > 0 ? "orange" : counts.p1 > 3 ? "violet" : "blue";
}

// Legacy v0/v1 priority rank preserved for byte-level compatibility on existing runs.
const DISPOSITION_RANK_LEGACY = Object.freeze({ create: 0, relate: 1, suggest: 2, needs_evidence: 3 });
const PRIORITY_RANK = Object.freeze({ high: 0, medium: 1, low: 2 });
const DAILY_CARD_CONTENT_BYTES = 24_000;

function compareActions(a, b) {
  return (DISPOSITION_RANK_LEGACY[a?.disposition] ?? 9) - (DISPOSITION_RANK_LEGACY[b?.disposition] ?? 9)
    || (PRIORITY_RANK[a?.priority] ?? 9) - (PRIORITY_RANK[b?.priority] ?? 9);
}

function refreshCardSection(section) {
  const lines = [section.heading, ...section.rows.slice(0, section.visible)];
  const fold = section.folded(section.visible);
  if (fold) lines.push(fold);
  section.text.content = lines.join('\n');
}

function limitDailyCard(card, sections) {
  // Feishu expects the card JSON as the request's `content` string. Leave
  // space for the other request fields and CLI/provider serialization.
  const contentBytes = () => Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) }), 'utf8');
  while (contentBytes() > DAILY_CARD_CONTENT_BYTES) {
    const candidates = sections.filter(section => section.visible > 1);
    const removable = candidates.length ? candidates : sections.filter(section => section.visible > 0);
    removable.sort((left, right) => right.discardRank(right.visible - 1) - left.discardRank(left.visible - 1));
    const section = removable[0];
    if (!section) throw new Error('Daily card metadata exceeds the Feishu request budget');
    section.visible -= 1;
    refreshCardSection(section);
  }
}

/**
 * @internal test seam — 仅用于单测直接验证三阶段折叠与预算上限，生产代码应通过 buildFeishuEnvelope 调用。
 */
export function limitDailyCardV2(card, sections, headlineElement) {
  const contentBytes = () => Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) }), 'utf8');

  // Stage A (keep >= 1 row per section) & Stage B (reduce down to 0, preserving heading + fold summary)
  while (contentBytes() > DAILY_CARD_CONTENT_BYTES) {
    const stageA = sections.filter((section) => section.visible > 1);
    const pool = stageA.length > 0 ? stageA : sections.filter((section) => section.visible > 0);
    if (pool.length === 0) break;
    pool.sort((left, right) => {
      const rankDiff = right.discardRank(right.visible - 1) - left.discardRank(left.visible - 1);
      if (rankDiff !== 0) return rankDiff;
      return right.sectionIndex - left.sectionIndex;
    });
    const chosen = pool[0];
    chosen.visible -= 1;
    refreshCardSection(chosen);
  }

  // Stage C: truncate headline by Unicode code points, then drop visible===0 low-priority sections before throwing.
  if (contentBytes() > DAILY_CARD_CONTENT_BYTES && headlineElement?.text?.content) {
    headlineElement.text.content = truncateCodePoints(headlineElement.text.content, 120);
  }
  if (contentBytes() > DAILY_CARD_CONTENT_BYTES) {
    const droppable = sections
      .filter((section) => section.visible === 0 && section.droppableRank !== undefined)
      .sort((left, right) => right.droppableRank - left.droppableRank || right.sectionIndex - left.sectionIndex);
    for (const section of droppable) {
      if (contentBytes() <= DAILY_CARD_CONTENT_BYTES) break;
      const idx = card.body.elements.indexOf(section.divElement);
      if (idx >= 0) {
        const start = idx > 0 && card.body.elements[idx - 1]?.tag === "hr" ? idx - 1 : idx;
        card.body.elements.splice(start, idx - start + 1);
      }
    }
  }
  if (contentBytes() > DAILY_CARD_CONTENT_BYTES) {
    throw new Error('Daily card metadata exceeds the Feishu request budget');
  }
}

function buildFeishuEnvelopeV2({ briefing, analysis, context, evidence, batchSeq }) {
  const viewModel = buildDailyReportViewModel({ briefing, analysis, context, evidence, batchSeq });
  if (!viewModel) return null;
  const { meta, headline, actions, promoted_p2_risks: promotedP2Risks, groups, connections } = viewModel;
  const { counts, signals } = meta;

  const signalParts = [];
  if (signals.risk_count > 0) signalParts.push(`⚠️ 风险 ${signals.risk_count}`);
  if (signals.action_create_count > 0) signalParts.push(`📌 拟建待办 ${signals.action_create_count}`);
  if (signals.gap_count > 0) signalParts.push(`🔍 缺口 ${signals.gap_count}`);

  const statsLine = `${counts.p0 > 0 ? "🔴" : counts.p1 > 0 ? "🟡" : "⚪"} **${counts.total} 封** · 🔴 ${counts.p0}  🟡 ${counts.p1}  ⚪ ${counts.p2}${signalParts.length ? `｜${signalParts.join(" · ")}` : ""}`;
  const headlineElement = {
    tag: "div",
    text: { tag: "lark_md", content: truncateCodePoints(larkText(headline, Number.MAX_SAFE_INTEGER), 360) },
  };
  const elements = [
    { tag: "div", text: { tag: "lark_md", content: statsLine } },
    headlineElement,
  ];

  const sections = [];
  const addSection = ({ heading, entries, totalCount, folded, droppableRank }) => {
    if (entries.length === 0) return;
    const textNode = { tag: "lark_md", content: "" };
    const divElement = { tag: "div", text: textNode };
    const section = {
      sectionIndex: sections.length,
      heading,
      rows: entries.map((entry) => entry.text),
      ranks: entries.map((entry) => entry.rank),
      visible: entries.length,
      totalCount,
      folded,
      discardRank: (idx) => entries[idx]?.rank ?? FEISHU_DISCARD_RANK.P2_NORMAL,
      droppableRank,
      text: textNode,
      divElement,
    };
    refreshCardSection(section);
    sections.push(section);
    elements.push({ tag: "hr" }, divElement);
  };

  // Section 1: 📌 行动与风险置顶 (actions + promoted P2 risks, sorted strictly ascending by discardRank)
  const topActionEntries = [
    ...actions.sorted.map((action, order) => {
      const deadlineInfo = action.deadline_info ?? resolveDeadlineDisplay(action, { format: larkText, compact: true });
      return {
        rank: feishuActionDiscardRank(action, deadlineInfo),
        order,
        text: `- ${renderDailyAction(action, action.mail_index, true)}`,
      };
    }),
    ...promotedP2Risks.map((item, idx) => ({
      rank: FEISHU_DISCARD_RANK.ACTION_P2_PROMOTED_RISK,
      order: actions.sorted.length + idx,
      text: `- ⚠️ 风险提级（P2 · 邮件 ${item.mail_index}）· ${larkText(item.subject, 80)} · 风险 ${larkText(item.risk, 110)}`,
    })),
  ].sort((left, right) => left.rank - right.rank || left.order - right.order);

  if (topActionEntries.length > 0) {
    const visibleTop = topActionEntries.slice(0, 8);
    addSection({
      heading: `**📌 行动与风险置顶 (${topActionEntries.length})**`,
      entries: visibleTop,
      totalCount: topActionEntries.length,
      folded: (visible) => (topActionEntries.length > visible
        ? `…其余 ${topActionEntries.length - visible} 项见本机 WebUI 晨报`
        : ""),
    });
  }

  // Section 2 & 3: 🔴 P0 (cap 15) & 🟡 P1 (cap 10)
  const levelConfig = [
    { level: "P0", icon: "🔴", label: "P0 优先处理", cap: 15, droppableRank: undefined },
    { level: "P1", icon: "🟡", label: "P1 值得关注", cap: 10, droppableRank: FEISHU_DISCARD_RANK.P1_NORMAL },
  ];
  for (const { level, icon, label, cap, droppableRank } of levelConfig) {
    const list = groups[level];
    if (list.length === 0) continue;
    const entries = list.map((item, order) => {
      const details = [...new Set([
        ...dailyMessageFlags(item, larkText, 1, 110),
        larkText(item.facts?.[0], 70),
        larkText(item.interpretation, 90),
      ].filter(Boolean))].join(" · ");
      return {
        rank: feishuMessageDiscardRank(level, item),
        order,
        item,
        text: `${icon} **${larkText(item.subject, 90)}**${details ? ` — ${details}` : ""}`,
      };
    }).sort((left, right) => left.rank - right.rank || left.order - right.order);

    addSection({
      heading: `**${icon} ${label} (${list.length})**`,
      entries: entries.slice(0, cap),
      totalCount: list.length,
      droppableRank,
      folded: (visible) => {
        if (list.length <= visible) return "";
        const hiddenPriority = entries.slice(visible).filter((entry) => attentionRank(entry.item) < 2).length;
        return `…其余 ${list.length - visible} 封已折叠${hiddenPriority ? `，另有 ${hiddenPriority} 封含风险或证据缺口` : ""}，详见本机 WebUI 晨报`;
      },
    });
  }

  // Section 4: 🔗 跨信关联 (cap 3)
  if (connections.length > 0) {
    const connEntries = connections.slice(0, 3).map((conn) => {
      const refs = conn.mail_indexes.length > 0 ? `（邮件 ${conn.mail_indexes.join("、")}）` : "";
      return {
        rank: FEISHU_DISCARD_RANK.CONNECTION,
        text: `- ${larkText(conn.summary, 140)}${refs}`,
      };
    });
    addSection({
      heading: `**🔗 跨信关联 (${connections.length})**`,
      entries: connEntries,
      totalCount: connections.length,
      droppableRank: FEISHU_DISCARD_RANK.CONNECTION,
      folded: (visible) => (connections.length > visible
        ? `…其余 ${connections.length - visible} 组关联见本机 WebUI 晨报`
        : ""),
    });
  }

  // Section 5: ⚪ P2 仅供知悉
  if (groups.P2.length > 0) {
    const allRegular = groups.P2.every((item) => attentionRank(item) === 2);
    if (allRegular && groups.P2.length > 5) {
      addSection({
        heading: `**⚪ P2 仅供知悉 (${groups.P2.length})**`,
        entries: [{
          rank: FEISHU_DISCARD_RANK.P2_NORMAL,
          text: `⚪ 共 ${groups.P2.length} 封常规通知邮件（无风险与缺口），详见本机 WebUI 晨报`,
        }],
        totalCount: groups.P2.length,
        droppableRank: FEISHU_DISCARD_RANK.P2_NORMAL,
        folded: (visible) => (visible === 0 ? `…${groups.P2.length} 封常规邮件已折叠，详见本机 WebUI 晨报` : ""),
      });
    } else {
      const p2Entries = groups.P2.map((item, order) => {
        const hasRisk = typeof item.risk === "string" && item.risk.trim().length > 0;
        const summary = hasRisk
          ? `⚠️ 风险已提级至顶部 · ${larkText(item.risk, 90)}`
          : [...new Set([
            ...dailyMessageFlags(item, larkText, 1, 90),
            larkText(item.interpretation || item.facts?.[0], 90),
          ].filter(Boolean))].join(" · ");
        return {
          rank: feishuMessageDiscardRank("P2", item),
          order,
          item,
          text: `⚪ **${larkText(item.subject, 90)}**${summary ? ` — ${summary}` : ""}`,
        };
      }).sort((left, right) => left.rank - right.rank || left.order - right.order);

      addSection({
        heading: `**⚪ P2 仅供知悉 (${groups.P2.length})**`,
        entries: p2Entries.slice(0, 3),
        totalCount: groups.P2.length,
        droppableRank: FEISHU_DISCARD_RANK.P2_NORMAL,
        folded: (visible) => {
          if (groups.P2.length <= visible) return "";
          const hiddenPriority = p2Entries.slice(visible).filter((entry) => attentionRank(entry.item) < 2).length;
          return `…其余 ${groups.P2.length - visible} 封已折叠${hiddenPriority ? `，另有 ${hiddenPriority} 封含风险或证据缺口` : ""}，详见本机 WebUI 晨报`;
        },
      });
    }
  }

  // Footer WebUI hint (omitted if briefing.run_id is absent)
  if (typeof briefing.run_id === "string" && briefing.run_id.trim()) {
    elements.push(
      { tag: "hr" },
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content: `完整原文、证据回执与一键待办转化，请查看本机 WebUI 晨报（run: \`${larkText(briefing.run_id, 120)}\`）。`,
        },
      },
    );
  }

  const subtitle = meta.batch_seq > 1
    ? `${meta.report_date} · 第 ${meta.batch_seq} 批 · 共 ${counts.total} 封`
    : `${meta.report_date} · 共 ${counts.total} 封`;

  const card = {
    schema: "2.0",
    header: {
      template: cardColor(counts),
      title: { content: "📬 邮件日报", tag: "plain_text" },
      subtitle: { content: subtitle, tag: "plain_text" },
    },
    body: { elements },
  };
  limitDailyCardV2(card, sections, headlineElement);

  return {
    schema_version: 2,
    pipeline: briefing.pipeline,
    run_id: briefing.run_id,
    source: "agent-analysis",
    counts,
    summary: larkText(analysis.summary, 500),
    card,
  };
}

export function buildFeishuEnvelope({
  briefing,
  analysis,
  context,
  evidence,
  dailyWorkflowPresentation = false,
  presentationVersion,
  batchSeq = 1,
} = {}) {
  validateAnalysisAgainstBriefing(analysis, briefing, { context, evidence });
  if (briefing.emails.length === 0) return null;

  const resolvedVersion = resolvePresentationVersion({
    pipeline: briefing.pipeline,
    dailyWorkflowPresentation,
    presentationVersion,
  });

  if (resolvedVersion === 2 && analysis.schema_version === 2) {
    return buildFeishuEnvelopeV2({ briefing, analysis, context, evidence, batchSeq });
  }

  const dailyPresentation = resolvedVersion === 1 && briefing.pipeline === 'daily' && analysis.schema_version === 2;
  const counts = briefingCounts(briefing);
  const emailMap = briefingEmailMap(briefing);
  const mode = cardMode(counts.total);
  const sections = [];
  const elements = [
    { tag: "div", text: { tag: "lark_md", content: `${counts.p0 > 0 ? "🔴" : counts.p1 > 0 ? "🟡" : "⚪"} **${counts.total} 封** · 🔴 ${counts.p0}  🟡 ${counts.p1}  ⚪ ${counts.p2}` } },
    { tag: "div", text: { tag: "lark_md", content: larkText(analysis.summary, 500) } },
  ];
  const addSection = (heading, rows, folded, discardRank) => {
    const section = { heading, rows, visible: rows.length, folded, discardRank, text: { tag: 'lark_md', content: '' } };
    refreshCardSection(section);
    sections.push(section);
    elements.push({ tag: 'hr' }, { tag: 'div', text: section.text });
  };
  for (const level of ["P0", "P1", "P2"]) {
    const messages = analysis.messages.filter((message) => emailMap.get(message.message_id)?.level === level);
    if (messages.length === 0) continue;
    if (dailyPresentation) messages.sort((left, right) => attentionRank(left) - attentionRank(right));
    const limit = level === "P0" ? 20 : mode === "MICRO" ? 5 : 12;
    const icon = level === 'P0' ? '🔴' : level === 'P1' ? '🟡' : '⚪';
    const rows = messages.slice(0, limit).map(message => {
      const email = emailMap.get(message.message_id);
      const details = dailyPresentation
        ? [...new Set([...dailyMessageFlags(message, larkText, 1, 110), larkText(message.facts?.[0], 70),
          larkText(message.interpretation, 90)].filter(Boolean))].join(' · ')
        : message.interpretation;
      return `${icon} **${larkText(email.subject, 90)}**${details ? ` — ${dailyPresentation ? details : larkText(details, 180)}` : ''}`;
    });
    addSection(`**${icon} ${level} (${messages.length})**`, rows, visible => {
      if (messages.length <= visible) return '';
      const hiddenPriority = dailyPresentation ? messages.slice(visible).filter(message => attentionRank(message) < 2).length : 0;
      return `…其余 ${messages.length - visible} 封已折叠${hiddenPriority ? `，另有 ${hiddenPriority} 封含风险或证据缺口，详见本机日报` : ''}`;
    }, index => attentionRank(messages[index]) * 10 + Number(level[1]));
  }
  if (analysis.actions.length > 0) {
    const actions = [...analysis.actions];
    const actionLevel = action => emailMap.get(action.message_id)?.level ?? 'P2';
    actions.sort(dailyPresentation ? (left, right) => actionLevel(left).localeCompare(actionLevel(right)) || compareActions(left, right) : compareActions);
    const rows = actions.slice(0, 10).map(action => dailyPresentation
      ? `- ${renderDailyAction(action, emailMap.get(action.message_id).mail_index, true)}`
      : `- ${analysis.schema_version === 2 ? `${actionDisposition(action)}：` : ''}${larkText(action.description, 180)}${action.deadline ? `（${action.deadline}）` : ''}`);
    addSection('**📌 行动与建议**', rows, visible => dailyPresentation && actions.length > visible
      ? `…其余 ${actions.length - visible} 项见本机日报` : '', index => 5 + Number(actionLevel(actions[index])[1]));
  }
  const date = dateFromBriefing(briefing);
  const card = {
    schema: '2.0',
    header: {
      template: cardColor(counts),
      title: { content: briefing.pipeline === 'patrol' ? '📬 邮件巡逻' : '📬 今日邮件', tag: 'plain_text' },
      subtitle: { content: `${date} · ${counts.total}封`, tag: 'plain_text' },
    },
    body: { elements },
  };
  if (dailyPresentation) limitDailyCard(card, sections);
  return {
    schema_version: 2,
    pipeline: briefing.pipeline,
    run_id: briefing.run_id,
    source: "agent-analysis",
    counts,
    summary: larkText(analysis.summary, 500),
    card,
  };
}

function actionDisposition(action) { return { create: '待办', relate: '关联已有任务', suggest: '建议', needs_evidence: '待核实证据' }[action.disposition] || '待办'; }

function renderDailyAction(action, mailIndex, compact = false) {
  const format = compact ? larkText : markdownText;
  const title = action.disposition === 'create' ? '拟新增待办' : actionDisposition(action);
  const { responsibility, evidence_refs, outcome, existing_action } = action;
  const refs = values => {
    const limit = compact ? 3 : values.length;
    const visible = values.slice(0, limit).join('、');
    return values.length > limit ? `${visible}，另 ${values.length - limit} 项见本机日报` : visible;
  };
  const responsibilityRefs = evidence_refs.filter(ref => responsibility?.evidence_refs.includes(ref));
  const responsibilityText = responsibilityRefs.length
    ? `本人${responsibility.kind === 'perform' ? '执行' : '协调'}（依据 ${refs(responsibilityRefs)}）`
    : '责任待确认';
  const furtherRefs = evidence_refs.filter(ref => !responsibilityRefs.includes(ref));
  const deadlineParts = resolveDeadlineDisplay(action, { format, compact }).parts;
  const details = [
    `${title} · ${format(action.description, compact ? 160 : 300)}`,
    `邮件 ${mailIndex}`, responsibilityText, ...deadlineParts,
  ];
  if (outcome) details.push(`成果 ${format(outcome, compact ? 100 : 300)}`);
  if (furtherRefs.length) details.push(`其他依据 ${refs(furtherRefs)}`);
  if (existing_action) details.push(`已有待办 #${existing_action.action_id}（版本 ${existing_action.version}）`);
  return details.join(' · ');
}

/** Compute canonical daily admission key shared between artifact creation and report hydration. */
export function computeDailyActionAdmissionKey({ messageId, description, outcome, responsibility }) {
  const kind = typeof responsibility === "string" ? responsibility : responsibility?.kind;
  if (!messageId || !kind) return null;
  return hashCanonical("daily-action-admission", 1, {
    message_id: messageId,
    description: text(description, Number.MAX_SAFE_INTEGER),
    outcome: text(outcome, Number.MAX_SAFE_INTEGER),
    responsibility: kind,
  });
}

export function buildActionItems({ briefing, analysis, context, evidence } = {}) {
  validateAnalysisAgainstBriefing(analysis, briefing, { context, evidence });
  if (analysis.actions.length === 0) return [];
  const grouped = new Map();
  for (const action of analysis.actions) {
    if (analysis.schema_version === 2 && action.disposition !== 'create') continue;
    if (!grouped.has(action.message_id)) grouped.set(action.message_id, []);
    grouped.get(action.message_id).push({
      description: analysis.schema_version === 2 ? text(action.description, Number.MAX_SAFE_INTEGER) : text(action.description, 500),
      ...(analysis.schema_version === 2 ? {
        admission_key: computeDailyActionAdmissionKey({
          messageId: action.message_id,
          description: action.description,
          outcome: action.outcome,
          responsibility: action.responsibility.kind,
        }),
        outcome: action.outcome,
      } : {}),
      deadline: action.deadline || null,
      priority: action.priority,
    });
  }
  const output = [...grouped.entries()].map(([message_id, items]) => ({ message_id, items }));
  assertContract("action-items-v1", output);
  return output;
}

export function artifactDigest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
