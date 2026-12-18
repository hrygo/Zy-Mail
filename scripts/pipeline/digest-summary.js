#!/usr/bin/env node
/**
 * digest-summary.js — Generate weekly / monthly email digest.
 *
 * Queries the local DB for a time window, aggregates stats / top senders /
 * P0-P1 highlights / action-item status / thread clusters, then writes a
 * structured briefing JSON. Optionally renders a Markdown file into
 * obsidian-output/ for Agent refinement or direct deploy.
 *
 * The script is READ-ONLY against the DB — it never marks read, never
 * archives, never sends anything. Pure aggregation.
 *
 * Usage:
 *   node digest-summary.js --week                 # last natural ISO week (Mon-Sun)
 *   node digest-summary.js --month                # last natural calendar month
 *   node digest-summary.js --week --md            # also render Markdown
 *   node digest-summary.js --since 2026-06-01 --until 2026-06-07
 *   node digest-summary.js --week --json-only     # skip .md (default writes both)
 *
 * Output:
 *   data/digest-briefing.json     (always)
 *   data/obsidian-output/<period>.md  (when --md)
 *
 * Exit codes: 0 = ok, 1 = error.
 */
import { getDb, initSchema, closeDb, LEVEL_SUBQUERY } from "../../src/db/index.js";
import { paths } from "../../src/paths.js";
import { config } from "../../src/config.js";
import {
  createAgentResult,
  errorAgentResult,
  writeAgentResult,
} from "../../src/cli/agent-result.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { cstDateStr, previousDate, previousNaturalWeek, previousNaturalMonth } from "../../src/util.js";

const DATA = paths.data;
const args = process.argv.slice(2);
const AGENT_JSON = args.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";

/**
 * Under `--agent-json` stdout carries exactly one document: the envelope.
 * Progress lines go to stderr, which is what every other pipeline script
 * does — otherwise the first `{` in the stream is no longer the start of the
 * envelope and a caller has to guess where the JSON begins.
 */
function log(...values) {
  if (AGENT_JSON) console.error(...values);
  else console.log(...values);
}

const OFFICE_REVIEW_REQUIRED_TABLES = Object.freeze([
  "office_contexts",
  "context_events",
  "context_situations",
  "situations",
  "context_knowledge",
  "knowledge_entries",
  "knowledge_revisions",
]);
const OFFICE_CONTEXT_KINDS = Object.freeze(["project", "topic"]);
const OFFICE_CONTEXT_STATUSES = Object.freeze(["active", "archived"]);
const OFFICE_SITUATION_STATUSES = Object.freeze(["active", "waiting", "snoozed", "completed", "ignored"]);

function isoTimestamp(value, field = "timestamp") {
  const input = typeof value === "function" ? value() : value;
  const date = input === undefined || input === null ? new Date() : new Date(input);
  if (!Number.isFinite(date.getTime())) throw new TypeError(`${field} must be a valid timestamp`);
  return date.toISOString();
}

function tableExists(db, table) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  } catch {
    return false;
  }
}

function emptyContextDimension() {
  return { created: 0, updated: 0 };
}

function contextDimensions(keys) {
  return Object.fromEntries(keys.map((key) => [key, emptyContextDimension()]));
}

function unavailableOfficeReview(asOf, missingTables, status = "unavailable", reasonCode = "OFFICE_REVIEW_TABLE_UNAVAILABLE") {
  return {
    schema_version: 1,
    status,
    available: false,
    degraded: true,
    reason_code: reasonCode,
    missing_tables: [...missingTables].sort(),
    as_of: asOf,
    contexts: null,
    situations: null,
    knowledge: null,
  };
}

export function buildOfficeReview(db, { since, until, as_of: requestedAsOf, asOf: requestedAsOfAlias, now } = {}) {
  const asOf = isoTimestamp(requestedAsOf ?? requestedAsOfAlias ?? now, "as_of");
  const missingTables = OFFICE_REVIEW_REQUIRED_TABLES.filter((table) => !tableExists(db, table));
  if (missingTables.length > 0) return unavailableOfficeReview(asOf, missingTables);

  try {
    const untilExclusive = previousDate(until, -1);
    const contextRows = db.prepare(`
      SELECT context_id, kind, status, created_at, updated_at
      FROM office_contexts
      ORDER BY context_id ASC
    `).all();
    const contextEventRows = db.prepare(`
      SELECT event_id, event_type, context_id, created_at
      FROM context_events
      WHERE event_type IN ('created', 'updated')
      ORDER BY created_at ASC, event_id ASC
    `).all();
    const eventsByContext = new Map();
    for (const event of contextEventRows) {
      const events = eventsByContext.get(event.context_id) || [];
      events.push(event);
      eventsByContext.set(event.context_id, events);
    }
    const contextsByKind = contextDimensions(OFFICE_CONTEXT_KINDS);
    const contextsByStatus = contextDimensions(OFFICE_CONTEXT_STATUSES);
    let contextsCreated = 0;
    let contextsUpdated = 0;
    const addContextCount = (row, type) => {
      if (type === "created") contextsCreated += 1;
      if (type === "updated") contextsUpdated += 1;
      if (contextsByKind[row.kind]) contextsByKind[row.kind][type] += 1;
      if (contextsByStatus[row.status]) contextsByStatus[row.status][type] += 1;
    };
    for (const row of contextRows) {
      const events = eventsByContext.get(row.context_id) || [];
      const hasCreatedEvent = events.some((event) => event.event_type === "created");
      const hasUpdatedEvent = events.some((event) => event.event_type === "updated");
      for (const event of events) {
        if (event.created_at >= since && event.created_at < untilExclusive) addContextCount(row, event.event_type);
      }
      // A hand-created/legacy row may predate its timeline event. Preserve a
      // useful count from the source timestamps only when that event type has
      // never been recorded; normal domain rows always use the event path.
      if (!hasCreatedEvent && row.created_at >= since && row.created_at < untilExclusive) {
        addContextCount(row, "created");
      }
      const changedAt = Date.parse(row.updated_at || "");
      const createdAt = Date.parse(row.created_at || "");
      const hasMeaningfulUpdate = Number.isFinite(changedAt) && Number.isFinite(createdAt)
        ? changedAt > createdAt
        : row.updated_at > row.created_at;
      if (!hasUpdatedEvent && hasMeaningfulUpdate && row.updated_at >= since && row.updated_at < untilExclusive) {
        addContextCount(row, "updated");
      }
    }

    // A Situation is part of the review while it is explicitly linked to any
    // Context. The link table is the source of truth; no title or email
    // similarity is inferred here. DISTINCT keeps a multiply-linked Situation
    // from inflating status and follow-up counts.
    const situationRows = db.prepare(`
      SELECT DISTINCT s.situation_id, s.status, s.next_follow_up_at
      FROM context_situations cs
      JOIN situations s ON s.situation_id = cs.situation_id
      ORDER BY s.situation_id ASC
    `).all();
    const situationStatusCounts = Object.fromEntries(OFFICE_SITUATION_STATUSES.map((status) => [status, 0]));
    const asOfMs = Date.parse(asOf);
    const asOfDay = cstDateStr(asOf);
    let overdueFollowUps = 0;
    let dueFollowUps = 0;
    for (const row of situationRows) {
      if (Object.hasOwn(situationStatusCounts, row.status)) situationStatusCounts[row.status] += 1;
      const followUpMs = Date.parse(row.next_follow_up_at || "");
      if (!Number.isFinite(followUpMs)) continue;
      if (followUpMs < asOfMs) overdueFollowUps += 1;
      else if (cstDateStr(row.next_follow_up_at) === asOfDay) dueFollowUps += 1;
    }

    const entryRows = db.prepare(`
      SELECT entry_id
      FROM knowledge_entries
      WHERE created_at >= ? AND created_at < ?
      ORDER BY entry_id ASC
    `).all(since, untilExclusive);
    const revisionRows = db.prepare(`
      SELECT DISTINCT r.entry_id
      FROM knowledge_revisions r
      WHERE r.created_at >= ? AND r.created_at < ?
      ORDER BY r.entry_id ASC
    `).all(since, untilExclusive);

    return {
      schema_version: 1,
      status: "available",
      available: true,
      degraded: false,
      reason_code: null,
      missing_tables: [],
      as_of: asOf,
      contexts: {
        created: contextsCreated,
        updated: contextsUpdated,
        by_kind: contextsByKind,
        by_status: contextsByStatus,
      },
      situations: {
        linked: situationRows.length,
        status_counts: situationStatusCounts,
        follow_up: {
          as_of: asOf,
          overdue: overdueFollowUps,
          due: dueFollowUps,
        },
      },
      knowledge: {
        entries_created: entryRows.length,
        revisions_created: revisionRows.length,
        entries_revised: revisionRows.length,
      },
    };
  } catch {
    return unavailableOfficeReview(asOf, [], "degraded", "OFFICE_REVIEW_QUERY_FAILED");
  }
}

// ── Argument parsing ───────────────────────────────────────

function parseArgs() {
  const opts = { since: null, until: null, period: null, md: false, jsonOnly: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--week") {
      opts.period = "week";
    } else if (a === "--month") {
      opts.period = "month";
    } else if (a === "--since" && args[i + 1]) {
      opts.since = args[++i];
    } else if (a === "--until" && args[i + 1]) {
      opts.until = args[++i];
    } else if (a === "--md") {
      opts.md = true;
    } else if (a === "--json-only") {
      opts.jsonOnly = true;
    }
  }
  // Resolve date range from explicit period, or default to last natural week.
  // --week  → previous natural ISO week (Mon–Sun, the last completed week)
  // --month → previous natural calendar month (1st – last day)
  // Explicit --since/--without --week/--month → custom range (unchanged).
  if (opts.period === "week") {
    const w = previousNaturalWeek();
    opts.since = opts.since || w.since;
    opts.until = opts.until || w.until;
  } else if (opts.period === "month") {
    const m = previousNaturalMonth();
    opts.since = opts.since || m.since;
    opts.until = opts.until || m.until;
  } else if (opts.since && opts.until) {
    opts.period = "custom";
  } else {
    // No explicit period and no full custom range → default to last natural week
    opts.period = "week";
    const w = previousNaturalWeek();
    opts.since = opts.since || w.since;
    opts.until = opts.until || w.until;
  }
  if (opts.jsonOnly) opts.md = false;
  else if (!opts.md && !opts.jsonOnly) opts.md = true; // default: write both
  return opts;
}

// ── SQL helpers ─────────────────────────────────────────────

// ── Aggregation ─────────────────────────────────────────────

export function buildDigest(db, opts) {
  const { since, until } = opts;
  const untilExclusive = previousDate(until, -1); // +1 day
  const generatedAt = isoTimestamp(opts.now ?? opts.clock, "now");

  // Overall counts by level and source
  const totals = db.prepare(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN c.level = 'P0' THEN 1 ELSE 0 END) as p0,
      SUM(CASE WHEN c.level = 'P1' THEN 1 ELSE 0 END) as p1,
      SUM(CASE WHEN c.level = 'P2' THEN 1 ELSE 0 END) as p2,
      SUM(CASE WHEN c.level IS NULL THEN 1 ELSE 0 END) as unclassified
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE e.date >= ? AND e.date < ? AND e.direction = 'inbound'
  `).get(since, untilExclusive);

  // Daily breakdown
  const byDay = db.prepare(`
    SELECT substr(e.date, 1, 10) as day,
           COUNT(*) as total,
           SUM(CASE WHEN c.level = 'P0' THEN 1 ELSE 0 END) as p0,
           SUM(CASE WHEN c.level = 'P1' THEN 1 ELSE 0 END) as p1
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE e.date >= ? AND e.date < ? AND e.direction = 'inbound'
    GROUP BY day ORDER BY day
  `).all(since, untilExclusive);

  // Top senders
  const topSenders = db.prepare(`
    SELECT e.from_addr, e.from_name,
           COUNT(*) as total,
           SUM(CASE WHEN c.level = 'P0' THEN 1 ELSE 0 END) as p0,
           SUM(CASE WHEN c.level = 'P1' THEN 1 ELSE 0 END) as p1,
           MAX(e.date) as last_seen
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE e.date >= ? AND e.date < ? AND e.direction = 'inbound'
    GROUP BY e.from_addr
    ORDER BY total DESC
    LIMIT 10
  `).all(since, untilExclusive);

  // P0 highlights (full subject + from + date + action count)
  const p0Highlights = db.prepare(`
    SELECT e.id, e.subject, e.from_addr, e.from_name, e.date, e.thread_id,
           (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') as pending_actions
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE e.date >= ? AND e.date < ? AND e.direction = 'inbound' AND c.level = 'P0'
    ORDER BY e.date DESC LIMIT 20
  `).all(since, untilExclusive);

  // P1 highlights (lighter)
  const p1Highlights = db.prepare(`
    SELECT e.id, e.subject, e.from_addr, e.from_name, e.date
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE e.date >= ? AND e.date < ? AND e.direction = 'inbound' AND c.level = 'P1'
    ORDER BY e.date DESC LIMIT 20
  `).all(since, untilExclusive);

  // Thread clusters (threads with 2+ emails in window)
  const threadClusters = db.prepare(`
    SELECT e.thread_id,
           COUNT(*) as msg_count,
           MIN(e.date) as first_date,
           MAX(e.date) as last_date,
           GROUP_CONCAT(e.subject, ' || ') as subjects
    FROM emails e
    WHERE e.date >= ? AND e.date < ? AND e.direction = 'inbound' AND e.thread_id IS NOT NULL
    GROUP BY e.thread_id
    HAVING msg_count >= 2
    ORDER BY msg_count DESC, last_date DESC
    LIMIT 10
  `).all(since, untilExclusive);

  // Action items status within window
  const actionStats = db.prepare(`
    SELECT ai.status,
           COUNT(*) as count,
           SUM(CASE WHEN ai.priority = 'high' THEN 1 ELSE 0 END) as high_priority,
           SUM(CASE WHEN ai.deadline IS NOT NULL AND ai.deadline < date('now') THEN 1 ELSE 0 END) as overdue
    FROM action_items ai
    JOIN emails e ON e.id = ai.email_id
    WHERE e.date >= ? AND e.date < ?
    GROUP BY ai.status
  `).all(since, untilExclusive);

  // Sent emails count (outbound)
  const sentCount = db.prepare(`
    SELECT COUNT(*) as cnt FROM emails
    WHERE date >= ? AND date < ? AND direction = 'outbound'
  `).get(since, untilExclusive).cnt;

  return {
    meta: {
      period: opts.period,
      since,
      until,
      generated_at: generatedAt,
      source: config.user.email || "local",
    },
    totals: {
      ...totals,
      sent: sentCount,
    },
    byDay,
    topSenders,
    p0Highlights,
    p1Highlights,
    threadClusters,
    actionStats,
    office_review: buildOfficeReview(db, {
      since,
      until,
      as_of: opts.as_of ?? generatedAt,
    }),
  };
}

// ── Markdown rendering ──────────────────────────────────────

export function renderMarkdown(d) {
  const { meta, totals, byDay, topSenders, p0Highlights, p1Highlights, threadClusters, actionStats } = d;
  const periodLabel = meta.period === "week" ? "周报" : meta.period === "month" ? "月报" : "周期摘要";
  const periodTitle = `${meta.since} ~ ${meta.until}`;

  const lines = [];
  lines.push("---");
  lines.push("type: email-digest-period");
  lines.push(`period: ${meta.period}`);
  lines.push(`since: ${meta.since}`);
  lines.push(`until: ${meta.until}`);
  lines.push(`source: ${meta.source}`);
  lines.push(`total: ${totals.total || 0}`);
  lines.push(`p0: ${totals.p0 || 0}`);
  lines.push(`p1: ${totals.p1 || 0}`);
  lines.push(`p2: ${totals.p2 || 0}`);
  lines.push("tags:");
  lines.push("  - 邮件");
  // Extra label tag (周报/月报/周期摘要) distinguishes period digests from
  // daily digests in vault search. This is a useful, intentional divergence
  // from the daily template (which only has tags: [邮件]).
  lines.push("  - " + periodLabel);
  lines.push("---");
  lines.push("");
  lines.push(`> [!summary] ${periodLabel} ${periodTitle} — 共 ${totals.total || 0} 封（P0:${totals.p0 || 0} P1:${totals.p1 || 0} P2:${totals.p2 || 0}），已发送 ${totals.sent || 0} 封`);
  lines.push("");

  // Daily trend
  if (byDay.length > 0) {
    lines.push("## 📅 每日趋势");
    lines.push("");
    lines.push("| 日期 | 总数 | P0 | P1 |");
    lines.push("|------|------|----|----|");
    for (const d of byDay) {
      lines.push(`| ${d.day} | ${d.total} | ${d.p0 || 0} | ${d.p1 || 0} |`);
    }
    lines.push("");
  }

  // Top senders
  if (topSenders.length > 0) {
    lines.push("## 👥 高频发件人");
    lines.push("");
    lines.push("| 发件人 | 总数 | P0 | P1 | 最近活跃 |");
    lines.push("|--------|------|----|----|---------|");
    for (const s of topSenders.slice(0, 8)) {
      const name = s.from_name || s.from_addr || "?";
      const last = (s.last_seen || "").slice(0, 10);
      lines.push(`| ${name} | ${s.total} | ${s.p0 || 0} | ${s.p1 || 0} | ${last} |`);
    }
    lines.push("");
  }

  // P0 highlights
  if (p0Highlights.length > 0) {
    lines.push(`## 🔴 P0 焦点（${p0Highlights.length}封）`);
    lines.push("");
    for (const e of p0Highlights.slice(0, 10)) {
      const date = (e.date || "").slice(0, 10);
      const from = e.from_name || e.from_addr || "?";
      const actionTag = e.pending_actions > 0 ? ` ⏫${e.pending_actions}待办` : "";
      lines.push(`- **${e.subject || "(无主题)"}** — ${from} (${date})${actionTag}`);
    }
    if (p0Highlights.length > 10) lines.push(`- ...及其他 ${p0Highlights.length - 10} 封`);
    lines.push("");
  }

  // P1 highlights
  if (p1Highlights.length > 0) {
    lines.push(`## 🟡 P1 关注（${p1Highlights.length}封）`);
    lines.push("");
    for (const e of p1Highlights.slice(0, 8)) {
      const date = (e.date || "").slice(0, 10);
      const from = e.from_name || e.from_addr || "?";
      lines.push(`- ${e.subject || "(无主题)"} — ${from} (${date})`);
    }
    if (p1Highlights.length > 8) lines.push(`- ...及其他 ${p1Highlights.length - 8} 封`);
    lines.push("");
  }

  // Thread clusters
  if (threadClusters.length > 0) {
    lines.push("## 🧵 活跃讨论线程");
    lines.push("");
    for (const t of threadClusters.slice(0, 6)) {
      const firstSubject = (t.subjects || "").split(" || ")[0] || "(无主题)";
      const span = t.first_date && t.last_date && t.first_date !== t.last_date
        ? `${(t.first_date || "").slice(0, 10)}→${(t.last_date || "").slice(0, 10)}`
        : (t.first_date || "").slice(0, 10);
      lines.push(`- **${firstSubject.slice(0, 60)}** (${t.msg_count}封, ${span})`);
    }
    lines.push("");
  }

  // Office review is metadata-only. It deliberately contains no Context
  // titles, Situation descriptions, Knowledge bodies, mail, attachments, or
  // source paths; those remain behind their respective explicit read APIs.
  if (d.office_review) {
    const review = d.office_review;
    lines.push("## 🗂️ 办公回顾");
    lines.push("");
    if (review.available !== true) {
      lines.push(`- 状态：${review.status || "unavailable"}（${review.reason_code || "OFFICE_REVIEW_UNAVAILABLE"}）`);
      const missing = Array.isArray(review.missing_tables) && review.missing_tables.length > 0
        ? review.missing_tables.join(", ")
        : "无可用表结构";
      lines.push(`- 统计不可用：${missing}`);
    } else {
      const contexts = review.contexts || { created: 0, updated: 0, by_kind: {}, by_status: {} };
      const situations = review.situations || { linked: 0, status_counts: {}, follow_up: { as_of: review.as_of, overdue: 0, due: 0 } };
      const knowledge = review.knowledge || { entries_created: 0, revisions_created: 0, entries_revised: 0 };
      lines.push(`- Context：本周期创建 ${contexts.created || 0}，更新 ${contexts.updated || 0}`);
      lines.push("");
      lines.push("| Context 维度 | 创建 | 更新 |");
      lines.push("|--------------|------|------|");
      for (const [kind, counts] of Object.entries(contexts.by_kind || {})) {
        lines.push(`| kind:${kind} | ${counts.created || 0} | ${counts.updated || 0} |`);
      }
      for (const [status, counts] of Object.entries(contexts.by_status || {})) {
        lines.push(`| status:${status} | ${counts.created || 0} | ${counts.updated || 0} |`);
      }
      lines.push("");
      lines.push(`- 已关联 Situation：${situations.linked || 0} 条`);
      lines.push("");
      lines.push("| Situation 状态 | 数量 |");
      lines.push("|----------------|------|");
      for (const [status, count] of Object.entries(situations.status_counts || {})) {
        lines.push(`| ${status} | ${count || 0} |`);
      }
      const followUp = situations.follow_up || { as_of: review.as_of, overdue: 0, due: 0 };
      lines.push("");
      lines.push(`- 跟进（as_of ${followUp.as_of || review.as_of || "未知"}）：逾期 ${followUp.overdue || 0}，到期 ${followUp.due || 0}`);
      lines.push(`- KnowledgeEntry：创建 ${knowledge.entries_created || 0}，修订 ${knowledge.revisions_created || 0}（涉及条目 ${knowledge.entries_revised || 0}）`);
    }
    lines.push("");
  }

  // Action items status
  const done = actionStats.find(a => a.status === "done")?.count || 0;
  const pending = actionStats.find(a => a.status === "pending")?.count || 0;
  const skipped = actionStats.find(a => a.status === "skipped")?.count || 0;
  const overdue = actionStats.reduce((s, a) => s + (a.overdue || 0), 0);
  const activeCompletionRate = (done + pending) > 0
    ? Math.round((done / (done + pending)) * 100)
    : 0;

  if (done + pending + skipped > 0) {
    lines.push("## ✅ 待办闭环");
    lines.push("");
    lines.push(`- 本周期产生待办：${done + pending + skipped} 条`);
    lines.push(`- 已完成：${done} 条（完成率 ${activeCompletionRate}%）`);
    lines.push(`- 待处理：${pending} 条${overdue > 0 ? `（其中 ${overdue} 条已逾期）` : ""}`);
    if (skipped > 0) lines.push(`- 已跳过：${skipped} 条`);
    lines.push("");
  }

  lines.push("---");
  lines.push(`> 生成时间：${meta.generated_at} · 数据源：本地 DB · 使用 \`zy-mail digest\` 重新生成`);
  lines.push("");

  return lines.join("\n");
}

function officeReviewHasData(review) {
  if (!review || review.available !== true) return false;
  const contexts = review.contexts || {};
  const situations = review.situations || {};
  const knowledge = review.knowledge || {};
  return Number(contexts.created || 0) > 0
    || Number(contexts.updated || 0) > 0
    || Number(situations.linked || 0) > 0
    || Number(knowledge.entries_created || 0) > 0
    || Number(knowledge.revisions_created || 0) > 0;
}

/**
 * Write the digest artifacts without touching any source/domain table.
 * `writeFile` and `makeDir` are injectable for deterministic failure tests.
 */
export function writeDigestOutputs(digest, {
  dataDir = DATA,
  obsidianOut = paths.obsidianOut,
  md = false,
  jsonOnly = false,
  writeFile = writeFileSync,
  makeDir = mkdirSync,
} = {}) {
  const meta = digest?.meta || {};
  const since = String(meta.since || "");
  const until = String(meta.until || "");
  const rangeTag = `${since.replace(/-/g, "")}_${until.replace(/-/g, "")}`;
  makeDir(dataDir, { recursive: true });
  const json = JSON.stringify(digest, null, 2);
  const jsonPath = resolve(dataDir, `digest-${rangeTag}.json`);
  const latestPath = resolve(dataDir, "digest-briefing.json");
  writeFile(jsonPath, json, "utf-8");
  writeFile(latestPath, json, "utf-8");

  const total = Number(digest?.totals?.total || 0);
  const shouldWriteMarkdown = md && !jsonOnly && (total > 0 || officeReviewHasData(digest?.office_review));
  if (!shouldWriteMarkdown) return { jsonPath, latestPath, mdPath: null };

  makeDir(obsidianOut, { recursive: true });
  const periodLabel = meta.period === "week" ? "周报"
    : meta.period === "month" ? "月报"
    : "周期摘要";
  const filename = `${until.replace(/-/g, "")}-${periodLabel}.md`;
  const mdPath = resolve(obsidianOut, filename);
  writeFile(mdPath, renderMarkdown(digest), "utf-8");
  return { jsonPath, latestPath, mdPath };
}

// ── Main ────────────────────────────────────────────────────

function agentExitCode(result) {
  if (result?.status === "blocked") return 2;
  if (result?.status === "failed") return 1;
  if (result?.status === "needs_user_action") return 10;
  return 0;
}

/**
 * The digest is the one command whose product is a file. Under `--agent-json`
 * the human console lines are not the result — an Agent that got `data: {}`
 * and no path had no way to reach the briefing it had just generated, which
 * made the weekly/monthly capability unreachable for the lane that needs it.
 * The envelope carries the numbers *and* the paths, so the caller never has
 * to know the `digest-<range>.json` naming convention.
 */
export function digestAgentResult(digest, outputs, opts) {
  const totals = digest.totals || {};
  const total = Number(totals.total || 0);
  return createAgentResult({
    command: "digest",
    code: "DIGEST_READY",
    message: "digest completed",
    data: {
      period: opts.period,
      since: opts.since,
      until: opts.until,
      totals,
      top_senders: digest.topSenders || [],
      action_stats: digest.actionStats || [],
      thread_clusters: digest.threadClusters || [],
      paths: {
        digest_json: outputs.jsonPath,
        digest_latest: outputs.latestPath,
        markdown: outputs.mdPath,
      },
    },
    // Only when a Markdown draft actually exists to review — `--json-only`
    // and an empty period both legitimately produce no `path`, and an
    // instruction the caller cannot follow is worse than none.
    nextAction: outputs.mdPath ? { code: "REVIEW_DIGEST_MARKDOWN", path: outputs.mdPath } : null,
    sideEffects: { localRead: true, localWrite: true },
    retryable: false,
  });
}

function main() {
  const opts = parseArgs();
  log(`=== Email Digest: ${opts.period} (${opts.since} ~ ${opts.until}) ===\n`);

  const db = getDb();
  initSchema(db);

  try {
    const digest = buildDigest(db, opts);

    const outputs = writeDigestOutputs(digest, { md: opts.md, jsonOnly: opts.jsonOnly });
    if (AGENT_JSON) {
      return digestAgentResult(digest, outputs, opts);
    }
    log(`Briefing: ${outputs.jsonPath}`);
    log(`  Total: ${digest.totals.total || 0} (P0:${digest.totals.p0 || 0} P1:${digest.totals.p1 || 0} P2:${digest.totals.p2 || 0})`);
    if (digest.topSenders.length > 0) {
      log(`  Top sender: ${digest.topSenders[0].from_name || digest.topSenders[0].from_addr}`);
    }
    log(`  Threads: ${digest.threadClusters.length} active clusters`);

    if (outputs.mdPath) {
      log(`\nMarkdown: ${outputs.mdPath}`);
      log("  → Run `zy-mail deploy` to publish to Obsidian vault, or refine with Agent first.");
    } else if ((digest.totals.total || 0) === 0) {
      log("\nNo emails in this period. Markdown render skipped.");
    }
    return null;
  } catch (error) {
    if (AGENT_JSON) {
      return errorAgentResult({
        command: "digest",
        error,
        sideEffects: { localRead: true, localWrite: true },
      });
    }
    console.error("Digest failed:", error.message || String(error));
    process.exitCode = 1;
    return null;
  } finally {
    closeDb();
  }
}

// Run only when executed directly (not when imported for tests).
if (process.argv[1] && process.argv[1].includes("digest-summary.js")) {
  const result = main();
  if (AGENT_JSON && result) writeAgentResult(result, { exitCode: agentExitCode(result) });
}
