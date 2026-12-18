#!/usr/bin/env node
/**
 * Generate adaptive Feishu card JSON from Obsidian digest .md files.
 * Reads data/obsidian-output/*.md, writes data/feishu-card.json.
 *
 * Adaptive modes based on email count:
 *   MICRO    (1-3 emails):   Rich per-email analysis inline
 *   LIGHT    (4-10 emails):  Per-email summaries with priority grouping
 *   STANDARD (11-30 emails): Priority-grouped, P0 detailed, rest condensed
 *   HEAVY    (31+ emails):   Dashboard stats + highlights
 *   INIT:                  Multi-day dashboard overview
 *
 * Usage: node feishu-card.js [--init] [--date YYYY-MM-DD]
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { normalizeSubject, execLarkCli } from "../../src/constants.js";
import { paths } from "../../src/paths.js";
import { parseDateArgs, getCstDate } from "../../src/util.js";
import { assertContract } from "../../src/contracts/index.js";
import { readArtifactManifest } from "../../src/services/pipeline-artifacts.js";

const DATA = paths.data;
const args = process.argv.slice(2);
const INIT_MODE = args.includes("--init");
const ALL_MODE = args.includes("--all");
const sourceDir = paths.obsidianOut;

function valueAfter(flag) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : null;
}

const manifestPath = valueAfter("--manifest");

// Shared CST (UTC+8) reference time — used for date comparisons and calendar
const CST_NOW = getCstDate();
const CST_TODAY = CST_NOW.toISOString().slice(0, 10);

// Date parsing is centralized in src/util.js → parseDateArgs so the file
// filter and card titling read from one validated source (ISS review followup).
const { dateFilter, datePrefix } = parseDateArgs(args, CST_TODAY);

function isAgentCard(value) {
  return value
    && value.schema_version === 2
    && ["patrol", "daily"].includes(value.pipeline)
    && typeof value.run_id === "string"
    && value.run_id.length > 0
    && value.card
    && typeof value.card === "object";
}

function fetchTodayCalendarEvents() {
  try {
    const todayStr = CST_TODAY;
    const calResult = execLarkCli([
      "calendar", "+agenda",
      "--start", `${todayStr}T00:00:00`,
      "--end", `${todayStr}T23:59:59`,
    ], { timeout: 10000 });
    const calData = JSON.parse(calResult);
    if (calData.ok && Array.isArray(calData.data)) return calData.data;
  } catch { /* calendar unavailable, skip */ }
  return [];
}

function buildCalendarElement(calendarEvents) {
  if (!calendarEvents.length) return null;
  const calLines = ["**📅 今日日程**"];
  for (const ev of calendarEvents.slice(0, 8)) {
    const st = ev.start_time;
    const timeStr = typeof st === "string" ? st.substring(11, 16)
      : st?.datetime ? st.datetime.substring(11, 16) : "";
    const title = ev.summary || ev.subject || "(无标题)";
    calLines.push(`🕐 ${timeStr} ${title}`);
  }
  return { tag: "div", text: { content: calLines.join("\n"), tag: "lark_md" } };
}

function normalizeActionForDedup(text) {
  return String(text || "").replace(/^截止[^—]*—\s*/, "").replace(/[^\w\u4e00-\u9fa5]/g, "").toLowerCase();
}

function queryUpcomingDeadlines(todayActionTexts = []) {
  let deadlineItems = [];
  try {
    const db = getDb();
    initSchema(db);
    const deadlineCutoff = new Date(CST_NOW.getTime() + 2 * 86400000).toISOString().slice(0, 10);
    deadlineItems = db.prepare(`
      SELECT ai.description, ai.deadline, e.subject, e.from_addr
      FROM action_items ai
      JOIN emails e ON e.id = ai.email_id
      WHERE ai.status = 'pending'
        AND ai.deadline IS NOT NULL
        AND ai.deadline <= ?
      ORDER BY ai.deadline ASC
      LIMIT 10
    `).all(deadlineCutoff);
  } catch { /* DB not available, skip */ }
  finally { try { closeDb(); } catch {} }

  const normalizedToday = todayActionTexts.map(normalizeActionForDedup).filter(Boolean);
  return deadlineItems.filter(d => {
    const normDesc = normalizeActionForDedup(d.description);
    return !normalizedToday.some(t => {
      const minLen = Math.min(t.length, normDesc.length);
      if (minLen < 8) return false;
      const matchLen = Math.min(minLen, 10);
      return t.slice(0, matchLen) === normDesc.slice(0, matchLen);
    });
  });
}

function buildDeadlineElement(filteredDeadlineItems) {
  if (!filteredDeadlineItems.length) return null;
  const dlLines = ["**⏰ 临近截止**"];
  const todayDl = CST_TODAY;
  const tomorrowDl = new Date(CST_NOW.getTime() + 86400000).toISOString().slice(0, 10);
  const yesterdayDl = new Date(CST_NOW.getTime() - 86400000).toISOString().slice(0, 10);
  for (const d of filteredDeadlineItems) {
    const dl = d.deadline || "?";
    const urgency = dl < yesterdayDl ? "⚠️ 已过期" : dl <= todayDl ? "🔴 今日到期" : dl <= tomorrowDl ? "🟠 明天到期" : "🟡 后天到期";
    dlLines.push(`${urgency} — ${d.description.slice(0, 80)}`);
    dlLines.push(`　📅 ${dl}　📧 ${d.subject?.slice(0, 40) || ""}`);
  }
  return { tag: "div", text: { content: dlLines.join("\n"), tag: "lark_md" } };
}

function extractTodayActionTextsForAgentCard() {
  const texts = [];
  if (existsSync(paths.actionItems)) {
    try {
      const entries = JSON.parse(readFileSync(paths.actionItems, "utf8"));
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          for (const item of entry?.items || []) {
            if (item?.description) texts.push(item.description);
          }
        }
      }
    } catch {}
  }
  return texts;
}

// The Agent may already have built the card from the same structured
// analysis that produced the direct report. Enrich only with live deploy-time
// reminders (today's calendar + cross-day D+2 deadlines) when available.
if (existsSync(paths.feishuCard)) {
  let agentCard = null;
  try {
    agentCard = JSON.parse(readFileSync(paths.feishuCard, "utf8"));
  } catch {
    // A malformed or legacy card is regenerated from the staged Markdown.
  }
  if (agentCard?.schema_version === 2 && agentCard?.source === "agent-analysis") {
    assertContract("feishu-envelope-v2", agentCard);
    if (!isAgentCard(agentCard)) {
      throw new Error("Invalid Agent card envelope: pipeline, run_id and card are required");
    }
    const cardElements = agentCard.card?.body?.elements;
    if (Array.isArray(cardElements)) {
      const hasCalendar = cardElements.some(el => typeof el?.text?.content === "string" && el.text.content.includes("📅 今日日程"));
      const hasDeadlines = cardElements.some(el => typeof el?.text?.content === "string" && el.text.content.includes("⏰ 临近截止"));
      const calEl = hasCalendar ? null : buildCalendarElement(fetchTodayCalendarEvents());
      const dlEl = hasDeadlines ? null : buildDeadlineElement(queryUpcomingDeadlines(extractTodayActionTextsForAgentCard()));
      let modified = false;
      if (calEl) {
        cardElements.unshift(calEl, { tag: "hr" });
        modified = true;
      }
      if (dlEl) {
        const searchFrom = calEl ? 2 : 0;
        const firstHr = cardElements.findIndex((el, idx) => idx >= searchFrom && el?.tag === "hr");
        const insertAt = firstHr >= 0 ? firstHr : cardElements.length;
        cardElements.splice(insertAt, 0, { tag: "hr" }, dlEl);
        modified = true;
      }
      if (modified) {
        assertContract("feishu-envelope-v2", agentCard);
        writeFileSync(paths.feishuCard, JSON.stringify(agentCard, null, 2), "utf-8");
      }
    }
    console.log(`Agent card already ready for run ${agentCard.run_id}; skipping legacy card generation.`);
    process.exit(0);
  }
}

// ═══════════════════════════════════════════════════
// Parsing
// ═══════════════════════════════════════════════════

function parseDigest(content) {
  const fm = {};
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (fmMatch) {
    for (const line of fmMatch[1].split("\n")) {
      // Split "p0: 2  p1: 1  p2: 2" into individual key:value pairs
      const tokens = line.split(/\s{2,}/);
      for (const token of tokens) {
        const colonIdx = token.indexOf(":");
        if (colonIdx > 0) {
          fm[token.slice(0, colonIdx).trim()] = token.slice(colonIdx + 1).trim();
        }
      }
    }
  }

  const summaryMatch = content.match(/\>\s*\[!summary\]\s*(.+)/);
  const summary = summaryMatch ? summaryMatch[1].trim() : "";

  // Actions
  const actions = [];
  const re = /-\s*\[\s*\]\s*(⏫|🔼)\s*(.+)/gu;
  let m;
  while ((m = re.exec(content)) !== null) {
    actions.push({ priority: m[1], text: m[2].trim() });
  }

  // Sections by priority
  const sections = { p0: [], p1: [], p2: [] };
  const headingParts = content.split(/\n(?=## )/);
  for (const part of headingParts) {
    if (/^## .*P0/.test(part)) sections.p0 = parseEmailEntries(part);
    else if (/^## .*P1/.test(part)) sections.p1 = parseEmailEntries(part);
    else if (/^## .*P2/.test(part)) sections.p2 = parseP2Section(part);
  }

  return { fm, summary, actions, sections };
}

function parseEmailEntries(sectionText) {
  const entries = [];
  const parts = sectionText.split(/\n(?=### )/);

  for (const part of parts) {
    if (!part.startsWith("### ")) continue;
    const title = part.match(/^### (.+)/)?.[1]?.trim() || "";

    // Meta
    const from = extractMeta(part, "发件人");
    const to = extractMeta(part, "收件人");
    const cc = extractMeta(part, "抄送");
    const date = extractMeta(part, "日期");
    const att = extractMeta(part, "附件");

    // Body: skip meta lines and blockquotes, collect everything else
    const bodyLines = [];
    for (const line of part.split("\n").slice(1)) {
      if (/^-\s*\*\*(发件人|收件人|抄送|附件|日期)\*\*/.test(line)) continue;
      if (/^\s*>/.test(line)) continue; // skip blockquote lines (callouts)
      if (line.trim()) bodyLines.push(line);
      else if (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] !== "") bodyLines.push("");
    }

    // Callouts (multi-line support)
    const callouts = [];
    let inCallout = false, cType = "", cLines = [];
    for (const line of part.split("\n")) {
      const cm = line.match(/^\s*>\s*\[!(\w+)\]\s*(.*)/);
      if (cm) {
        if (inCallout && cLines.length) callouts.push({ type: cType, text: cLines.join(" ").trim() });
        inCallout = true; cType = cm[1];
        cLines = cm[2].trim() ? [cm[2].trim()] : [];
      } else if (inCallout && /^\s*>\s*(.*)/.test(line)) {
        const t = line.replace(/^\s*>\s*/, "").trim();
        if (t) cLines.push(t);
      } else if (inCallout) {
        callouts.push({ type: cType, text: cLines.join(" ").trim() });
        inCallout = false;
      }
    }
    if (inCallout && cLines.length) callouts.push({ type: cType, text: cLines.join(" ").trim() });

    entries.push({ title, from, to, cc, date, attachments: att, body: bodyLines.join("\n").trim(), callouts });
  }
  return entries;
}

function extractMeta(text, field) {
  const re = new RegExp(`\\*\\*${field}\\*\\*[：:]\\s*(.+)`);
  return text.match(re)?.[1]?.trim() || "";
}

function parseP2Section(sectionText) {
  const rows = [];
  const tableMatch = sectionText.match(/\|.*\|.*\|\n\|[\s\-:|]+\|\n([\s\S]*)/);
  if (tableMatch) {
    for (const row of tableMatch[1].trim().split("\n")) {
      const cells = row.split("|").map(c => c.trim()).filter(Boolean);
      if (cells.length >= 2) rows.push({ subject: cells[0], sender: cells[1], note: cells.slice(2).join(" ") });
    }
  }
  if (rows.length === 0) {
    const items = sectionText.match(/-\s+(.+)/g) || [];
    for (const item of items) rows.push({ subject: item.replace(/^-\s+/, "").trim(), sender: "", note: "" });
  }
  return rows;
}

// ═══════════════════════════════════════════════════
// File reading + filtering
// ═══════════════════════════════════════════════════

if (!existsSync(sourceDir)) { console.error("No source dir:", sourceDir); process.exit(1); }

let mdFiles = readdirSync(sourceDir).filter(f => f.endsWith(".md")).sort();
const artifactManifest = manifestPath ? readArtifactManifest(manifestPath) : null;
if (artifactManifest) {
  const allowed = new Set(artifactManifest.files.markdown);
  mdFiles = mdFiles.filter((filename) => allowed.has(filename));
}

// Only include .md files matching the target date.
// In DAILY mode: filter to today's date (CST) to prevent stale files from polluting the card.
// In INIT mode or --all: include everything (multi-day batch).
// Explicit --date YYYY-MM-DD overrides the filter.
if (!INIT_MODE && !ALL_MODE) {
  const target = (dateFilter || CST_TODAY).replace(/-/g, ""); // YYYYMMDD
  mdFiles = mdFiles.filter(f => f.startsWith(target));
}
if (mdFiles.length === 0) { console.log("No .md files, skipping card."); process.exit(0); }
console.log(`  Card will include ${mdFiles.length} day(s): ${mdFiles.map(f => f.substring(0, 8)).join(", ")}`);

const digests = mdFiles.map(f => parseDigest(readFileSync(resolve(sourceDir, f), "utf-8")));
const total = digests.reduce((s, d) => s + (parseInt(d.fm.total) || 0), 0);
const totalP0 = digests.reduce((s, d) => s + (parseInt(d.fm.p0) || 0), 0);
const totalP1 = digests.reduce((s, d) => s + (parseInt(d.fm.p1) || 0), 0);
const totalP2 = digests.reduce((s, d) => s + (parseInt(d.fm.p2) || 0), 0);
const allActions = digests.flatMap(d => d.actions);

// ═══════════════════════════════════════════════════
// Mode: MICRO | LIGHT | STANDARD | HEAVY | INIT
// ═══════════════════════════════════════════════════

function cardMode(count, isInit) {
  if (isInit) return "INIT";
  if (count <= 3) return "MICRO";
  if (count <= 10) return "LIGHT";
  if (count <= 30) return "STANDARD";
  return "HEAVY";
}
const mode = cardMode(total, INIT_MODE);

// Body length limit per entry, adaptive by mode
const bodyLimits = { MICRO: 800, LIGHT: 300, STANDARD: 200, HEAVY: 120, INIT: 80 };
const bodyLimit = bodyLimits[mode] || 300;

// ═══════════════════════════════════════════════════
// Element builders
// ═══════════════════════════════════════════════════

function richEntry(entry, icon) {
  const els = [];
  els.push({ tag: "div", text: { content: `${icon} **${entry.title}**`, tag: "lark_md" } });

  // Meta (compact single line)
  const meta = [];
  if (entry.from) meta.push(`👤 ${entry.from}`);
  if (entry.cc) meta.push(`📋 ${entry.cc}`);
  if (meta.length) els.push({ tag: "div", text: { content: meta.join("　"), tag: "lark_md" } });

  // Body
  if (entry.body) {
    const body = entry.body.replace(/\n{2,}/g, "\n").slice(0, bodyLimit);
    els.push({ tag: "div", text: { content: body, tag: "lark_md" } });
  }

  // Callouts
  for (const c of entry.callouts || []) {
    const ci = c.type === "warning" ? "⚠️" : c.type === "tip" ? "💡" : "📌";
    els.push({ tag: "div", text: { content: `${ci} ${c.text.slice(0, 200)}`, tag: "lark_md" } });
  }
  return els;
}

function compactEntry(entry, icon) {
  let text = `${icon} **${entry.title}**`;
  if (entry.from) text += ` — ${entry.from.replace(/<.*>/, "").trim()}`;
  if (entry.body) {
    const first = entry.body.split("\n").find(l => l.trim() && !l.startsWith(">") && !l.startsWith("---")) || "";
    if (first) text += `\n　${first.slice(0, 120)}`;
  }
  return { tag: "div", text: { content: text, tag: "lark_md" } };
}

// ═══════════════════════════════════════════════════
// Build card body (adaptive)
// Thread grouping: merge same-subject entries into one line with count

function stripRePrefix(subject) {
  return normalizeSubject(subject);
}

function groupThreadEntries(entries, icon) {
  const groups = new Map();
  for (const e of entries) {
    const key = stripRePrefix(e.title).toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const lines = [];
  for (const [, group] of groups) {
    if (group.length === 1) {
      lines.push(compactEntry(group[0], icon));
    } else {
      const title = stripRePrefix(group[0].title);
      const senders = group.map(e => e.from.replace(/<.*>/, "").trim()).filter(Boolean).join("、");
      lines.push({ tag: "div", text: { content: `${icon} **${title.slice(0, 50)}** (${group.length}封) — ${senders}`, tag: "lark_md" } });
    }
  }
  return lines;
}

// ═══════════════════════════════════════════════════

const elements = [];

// ── Calendar: fetch today's agenda via lark-cli ──
const calEl = buildCalendarElement(fetchTodayCalendarEvents());
if (calEl) {
  elements.push(calEl, { tag: "hr" });
}

// Stats bar
const statsIcon = totalP0 > 0 ? "🔴" : totalP1 > 0 ? "🟡" : "⚪";
const statsText = INIT_MODE
  ? `${statsIcon} **${digests.length}天 · ${total} 封** · 🔴 ${totalP0}  🟡 ${totalP1}  ⚪ ${totalP2}`
  : `${statsIcon} **${total} 封** · 🔴 ${totalP0}  🟡 ${totalP1}  ⚪ ${totalP2}`;
elements.push({ tag: "div", text: { content: statsText, tag: "lark_md" } });

// Deadline reminders from action_items table
const dlEl = buildDeadlineElement(queryUpcomingDeadlines(allActions.map(a => a.text)));
if (dlEl) {
  elements.push({ tag: "hr" }, dlEl);
}

// Actions
if (allActions.length > 0) {
  elements.push({ tag: "hr" });
  const urgent = allActions.filter(a => a.priority === "⏫").slice(0, 5);
  const normal = allActions.filter(a => a.priority === "🔼").slice(0, 5);
  const lines = [];
  if (urgent.length) lines.push("**⚠️ 紧急待办**", ...urgent.map(a => `🔴 ${a.text.slice(0, 80)}`));
  if (normal.length) lines.push("**📌 待办**", ...normal.map(a => `🟡 ${a.text.slice(0, 80)}`));
  elements.push({ tag: "div", text: { content: lines.join("\n"), tag: "lark_md" } });
}

// === Adaptive body ===

if (mode === "MICRO") {
  // 1-3 emails: rich per-email analysis with full detail
  for (const d of digests) {
    elements.push({ tag: "hr" });

    const allEntries = [
      ...d.sections.p0.map(e => ({ ...e, icon: "🔴" })),
      ...d.sections.p1.map(e => ({ ...e, icon: "🟡" })),
    ];

    if (allEntries.length > 0) {
      for (const entry of allEntries) elements.push(...richEntry(entry, entry.icon));
    }

    // P2 entries have {subject, sender, note} not {title, from, body}
    if (d.sections.p2.length > 0) {
      const p2Lines = d.sections.p2.slice(0, 5).map(r => `⚪ ${r.subject}${r.note ? " — " + r.note : ""}`);
      if (d.sections.p2.length > 5) p2Lines.push(`　...及其他 ${d.sections.p2.length - 5} 封`);
      elements.push({ tag: "div", text: { content: p2Lines.join("\n"), tag: "lark_md" } });
    }

    // Summary
    elements.push({ tag: "div", text: { content: d.summary, tag: "lark_md" } });
  }

} else if (mode === "LIGHT") {
  // 4-10 emails: per-email summaries grouped by priority
  elements.push({ tag: "hr" });

  for (const d of digests) {
    if (d.sections.p0.length) {
      elements.push({ tag: "div", text: { content: `**🔴 P0 紧急 (${d.sections.p0.length})**`, tag: "lark_md" } });
      for (const e of d.sections.p0) elements.push(...richEntry(e, "🔴"));
    }
    if (d.sections.p1.length) {
      elements.push({ tag: "div", text: { content: `**🟡 P1 关注 (${d.sections.p1.length})**`, tag: "lark_md" } });
      elements.push(...groupThreadEntries(d.sections.p1, "🟡"));
    }
    if (d.sections.p2.length) {
      elements.push({ tag: "div", text: { content: `**⚪ P2 (${d.sections.p2.length}封)**`, tag: "lark_md" } });
      const p2 = d.sections.p2.slice(0, 6).map(r => `　⚪ ${r.subject}${r.note ? " — " + r.note : ""}`);
      if (d.sections.p2.length > 6) p2.push(`　...及其他 ${d.sections.p2.length - 6} 封`);
      elements.push({ tag: "div", text: { content: p2.join("\n"), tag: "lark_md" } });
    }
    if (!d.sections.p0.length && !d.sections.p1.length && !d.sections.p2.length) {
      elements.push({ tag: "div", text: { content: d.summary, tag: "lark_md" } });
    }
  }

} else if (mode === "STANDARD") {
  // 11-30 emails: P0 detailed, P1/P2 condensed
  elements.push({ tag: "hr" });
  const allP0 = digests.flatMap(d => d.sections.p0);
  const allP1 = digests.flatMap(d => d.sections.p1);

  if (allP0.length) {
    elements.push({ tag: "div", text: { content: `**🔴 P0 紧急 (${allP0.length}封)**`, tag: "lark_md" } });
    for (const e of allP0.slice(0, 6)) elements.push(...richEntry(e, "🔴"));
  }
  if (allP1.length) {
    elements.push({ tag: "div", text: { content: `**🟡 P1 关注 (${allP1.length}封)**`, tag: "lark_md" } });
    elements.push(...groupThreadEntries(allP1.slice(0, 10), "🟡"));
  }
  elements.push({ tag: "div", text: { content: `**⚪ P2** — ${totalP2}封参考邮件`, tag: "lark_md" } });

} else {
  // INIT / HEAVY: multi-day dashboard
  elements.push({ tag: "hr" });
  const dateLines = digests.map(d => {
    const p0 = parseInt(d.fm.p0) || 0;
    const marker = p0 > 3 ? "🔴" : p0 > 0 ? "🟡" : "⚪";
    return `${marker} **${d.fm.date || "?"}** (${d.fm.total || "?"}封) ${d.summary.slice(0, 50)}`;
  });
  // Chunk to avoid lark_md limits
  for (let i = 0; i < dateLines.length; i += 15) {
    elements.push({ tag: "div", text: { content: dateLines.slice(i, i + 15).join("\n"), tag: "lark_md" } });
  }
}

// Footer
elements.push({ tag: "hr" });
elements.push({ tag: "div", text: { tag: "lark_md", content: `${INIT_MODE ? "INIT" : "DAILY"} | ${mode} | Agent 分析` } });

// ═══════════════════════════════════════════════════
// Header: clean, non-overlapping with body
// ═══════════════════════════════════════════════════

const headerDate = digests.length === 1
  ? (digests[0].fm.date || datePrefix.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3"))
  : `${digests[0].fm.date} ~ ${digests[digests.length - 1].fm.date}`;

let headerTitle, headerSubtitle, templateColor;

if (INIT_MODE) {
  headerTitle = "📬 邮件归档初始化";
  headerSubtitle = `${digests.length}天 · ${total}封 · ${headerDate}`;
  templateColor = "indigo";
} else {
  headerTitle = "📬 今日邮件";
  if (mode === "MICRO") {
    // Use subject line as subtitle for immediate context
    const subjects = [...digests[0].sections.p0, ...digests[0].sections.p1].map(e => e.title);
    if (subjects.length === 1) {
      headerSubtitle = subjects[0].slice(0, 60);
    } else if (subjects.length > 1) {
      headerSubtitle = `${subjects.length}封 — ${subjects[0].slice(0, 30)}`;
    } else {
      const summaryContent = digests[0].summary.replace(/^\d{4}-\d{2}-\d{2}\s*共\s*\d+\s*封[^—]*—\s*/, "");
      headerSubtitle = summaryContent.slice(0, 60);
    }
  } else {
    headerSubtitle = `${headerDate} · ${total}封`;
  }
  templateColor = totalP0 > 3 ? "red" : totalP0 > 0 ? "orange" : totalP1 > 3 ? "violet" : "blue";
}

const card = {
  schema: "2.0",
  header: {
    template: templateColor,
    title: { content: headerTitle, tag: "plain_text" },
    subtitle: { content: headerSubtitle, tag: "plain_text" },
  },
  body: { elements },
};

writeFileSync(paths.feishuCard, JSON.stringify(card, null, 2), "utf-8");
console.log(`Card: ${mode} mode, ${mdFiles.length} days, ${total} emails, ${allActions.length} actions`);
