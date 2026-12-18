#!/usr/bin/env node
/**
 * Ranking-quality benchmark for keyword search.
 *
 * The performance benchmark (benchmark-mail-search.js) measures latency. This
 * one measures whether the *order* is right, which is what a user feels and
 * what a latency number cannot tell you.
 *
 * Relevance labels here are objective by construction rather than hand-judged.
 * For every query the corpus is seeded with a deliberate cast:
 *
 *   gold        matches the term in subject AND repeatedly in body, moderately recent
 *   freshWeak   matches the term in the subject only, but is the newest mail
 *   oldStrong   exactly as strong as gold, but old
 *   freshBody   matches only in the body, and is recent
 *   attachment  matches only through an attachment filename, and is newest
 *
 * The intended answer is gold: it is the mail that actually is about the term.
 * freshWeak is the trap. A ranking that simply chases recency promotes
 * freshWeak above gold, which is precisely the behaviour the old hard-level
 * ordering had (every subject hit sorted by date, body evidence discarded).
 * The legacy ordering is computed side by side so a change in the rules shows
 * up as a measured delta instead of a matter of opinion.
 *
 * Usage:
 *   node scripts/benchmark-mail-ranking.js [--filler 3000]
 */
import { createDatabase } from "../src/db/driver.js";
import {
  createSearchIndexSchema,
  initSchema,
  isFtsAvailable,
  rebuildEmailsFts,
  setSearchIndexStatus,
} from "../src/db/index.js";
import { buildKeywordSearchPlan } from "../src/services/search-query.js";
import { DEFAULT_SEARCH_RANKING, resolveSearchRanking } from "../src/services/search-ranking.js";
import { compactSqlExpression } from "../src/services/search-normalize.js";

function readNumberArg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = Number(process.argv[index + 1]);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

// The vocabulary must be substring-free across the three lists. Otherwise one
// scenario's seeded mail matches another scenario's query, and the measurement
// reports interference instead of ranking quality.
const TOPICS = ["合同", "发票", "报价", "会议", "预算", "方案", "评审", "进度", "审批", "报销"];
const LONG_TOPICS = ["立项进展", "季度汇报", "风险评估", "交付总结"];
const FILLER_WORDS = ["周报", "排期", "值班", "巡检", "工单", "台账", "纪要", "简报"];
const NAMES = ["张伟", "李娜", "王芳", "刘洋", "陈静", "赵磊"];

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function isoDaysAgo(days) {
  const base = Date.UTC(2026, 8, 28, 9, 0, 0);
  return new Date(base - days * 86400000).toISOString().replace(".000", "").replace("Z", "+00:00");
}

function seedFiller(db, count, random) {
  const insert = db.prepare(`
    INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const daysAgo = Math.floor(Math.pow(random(), 2.2) * 360);
      insert.run(
        `${FILLER_WORDS[index % FILLER_WORDS.length]} ${index}`,
        `同事${index % 50}`,
        `filler${index % 200}@example.com`,
        isoDaysAgo(daysAgo),
        `${FILLER_WORDS[(index + 3) % FILLER_WORDS.length]}的日常记录，与检索主题无关。`,
        index % 2 === 0 ? "inbound" : "outbound",
      );
    }
  })();
}

/**
 * Seed the five-role cast for one query term and return the intended answer.
 */
function seedScenario(db, term, index, options = {}) {
  const insert = db.prepare(`
    INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertAttachment = db.prepare(
    "INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, ?, ?)",
  );
  const repeats = (n) => Array.from({ length: n }, () => term).join(" ");
  const senderHit = options.senderHit === true;

  const add = ({ subject, fromName, body, daysAgo, filename, summary }) => {
    const id = Number(insert.run(
      subject,
      fromName,
      `${fromName}@example.com`,
      isoDaysAgo(daysAgo),
      body,
      "inbound",
    ).lastInsertRowid);
    if (filename) insertAttachment.run(id, filename, summary || "常规附件");
    return id;
  };

  const gold = add({
    subject: `${term} 线索${index}`,
    fromName: senderHit ? `${term} 专属组` : `线索${index} 组`,
    body: `${repeats(5)} 关键决议如下，请确认。`,
    daysAgo: 20,
  });
  const freshWeak = add({
    subject: `${term} 日常沟通`,
    fromName: "运营组",
    body: "本周工作小结，无其他内容。",
    daysAgo: 2,
  });
  const oldStrong = add({
    subject: `${term} 卷宗${index}`,
    fromName: `卷宗${index} 组`,
    body: `${repeats(5)} 历史归档内容。`,
    daysAgo: 200,
  });
  const freshBody = add({
    subject: "日常事务跟进",
    fromName: `综${index}组`,
    body: `${repeats(2)} 顺带提及。`,
    daysAgo: 3,
  });
  const attachment = add({
    subject: "资料归档",
    fromName: `档${index}组`,
    body: "见附件。",
    daysAgo: 1,
    filename: `${term}材料.pdf`,
  });

  return { term, gold, distractors: [freshWeak, oldStrong, freshBody, attachment] };
}

/** The ordering this change replaced: hard field level, zero score, newest first. */
function legacyOrder(db, term, limit) {
  const ctes = `
    email_search_candidates AS (
      SELECT id AS email_id, 1 AS match_priority, 0.0 AS match_score FROM emails
        WHERE ${compactSqlExpression("from_name")} LIKE :p ESCAPE '\\' OR ${compactSqlExpression("from_addr")} LIKE :p ESCAPE '\\'
      UNION ALL SELECT id, 2, 0.0 FROM emails WHERE ${compactSqlExpression("subject")} LIKE :p ESCAPE '\\'
      UNION ALL SELECT id, 3, 0.0 FROM emails WHERE ${compactSqlExpression("text_body")} LIKE :p ESCAPE '\\'
      UNION ALL SELECT email_id, 4, 0.0 FROM attachments WHERE ${compactSqlExpression("filename")} LIKE :p ESCAPE '\\'
      UNION ALL SELECT email_id, 5, 0.0 FROM attachments WHERE ${compactSqlExpression("content_summary")} LIKE :p ESCAPE '\\'
    ),
    email_search_ranked AS (
      SELECT email_id, match_priority, match_score,
        ROW_NUMBER() OVER (PARTITION BY email_id ORDER BY match_priority ASC, match_score ASC) AS match_row
      FROM email_search_candidates
    ),
    email_search_matches AS (
      SELECT email_id, match_priority, match_score FROM email_search_ranked WHERE match_row = 1
    )`;
  return db.prepare(`WITH ${ctes} SELECT e.id AS id FROM emails e
    JOIN email_search_matches m ON m.email_id = e.id
    ORDER BY m.match_priority ASC, e.date DESC, e.id DESC LIMIT ${limit}`)
    .all({ p: `%${term}%` }).map((row) => row.id);
}

function currentOrder(db, term, limit, ranking) {
  const plan = buildKeywordSearchPlan(db, term, { alias: "e", matchAlias: "m", ranking });
  return {
    mode: plan.mode,
    ids: db.prepare(`WITH ${plan.ctes} SELECT e.id AS id FROM emails e
      JOIN email_search_matches m ON m.email_id = e.id
      ORDER BY ${plan.orderBy}, e.date DESC, e.id DESC LIMIT ${limit}`)
      .all(...plan.params).map((row) => row.id),
  };
}

const reciprocalRank = (ids, goldId) => {
  const position = ids.indexOf(goldId);
  return position < 0 ? 0 : 1 / (position + 1);
};
const dcg = (ids, goldId) => {
  const position = ids.indexOf(goldId);
  return position < 0 ? 0 : 1 / Math.log2(position + 2);
};

const fillerCount = readNumberArg("--filler", 3000);
const db = createDatabase(":memory:");
initSchema(db);
seedFiller(db, fillerCount, makeRandom(20260928));

const scenarios = [
  // Two-character CJK topics always take the LIKE path in a real mailbox.
  ...TOPICS.map((term, index) => seedScenario(db, term, index)),
  // Sender-name lookups must keep surfacing that person's mail first.
  ...NAMES.map((term, index) => seedScenario(db, term, 100 + index, { senderHit: true })),
  // Longer terms exercise the trigram FTS path.
  ...LONG_TOPICS.map((term, index) => seedScenario(db, term, 200 + index)),
];

const ftsReady = createSearchIndexSchema(db) && isFtsAvailable(db);
if (ftsReady) {
  rebuildEmailsFts(db);
  setSearchIndexStatus(db, "ready");
}

const LIMIT = 5;
const currentRows = [];
const legacyRows = [];
const pathCounts = {};

for (const scenario of scenarios) {
  const current = currentOrder(db, scenario.term, LIMIT, DEFAULT_SEARCH_RANKING);
  pathCounts[current.mode] = (pathCounts[current.mode] || 0) + 1;
  const legacy = legacyOrder(db, scenario.term, LIMIT);
  currentRows.push({
    term: scenario.term,
    rank: current.ids.indexOf(scenario.gold) + 1,
    rr: reciprocalRank(current.ids, scenario.gold),
    ndcg: dcg(current.ids, scenario.gold),
  });
  legacyRows.push({
    term: scenario.term,
    rank: legacy.indexOf(scenario.gold) + 1,
    rr: reciprocalRank(legacy, scenario.gold),
    ndcg: dcg(legacy, scenario.gold),
  });
}

const mean = (rows, key) => Number((rows.reduce((sum, row) => sum + row[key], 0) / Math.max(1, rows.length)).toFixed(4));
const summarize = (name, rows) => ({
  name,
  queries: rows.length,
  top1: Number((rows.filter((row) => row.rank === 1).length / Math.max(1, rows.length)).toFixed(4)),
  mrr: mean(rows, "rr"),
  ndcgAt5: mean(rows, "ndcg"),
});

const report = {
  fillerCorpus: fillerCount,
  ftsIndex: ftsReady ? "ready" : "unavailable",
  queryPaths: pathCounts,
  legacy: summarize("legacy (hard field level, zero score, date desc)", legacyRows),
  current: summarize("current (weighted blend + bounded recency)", currentRows),
};
report.delta = {
  top1: Number((report.current.top1 - report.legacy.top1).toFixed(4)),
  mrr: Number((report.current.mrr - report.legacy.mrr).toFixed(4)),
  ndcgAt5: Number((report.current.ndcgAt5 - report.legacy.ndcgAt5).toFixed(4)),
};
report.misplaced = currentRows.filter((row) => row.rank !== 1).map((row) => `${row.term}@${row.rank}`);

console.log(JSON.stringify(report, null, 2));

// Sensitivity sweep: shows what each configurable knob actually does to the
// metric, so tuning is a measurement rather than a guess.
const sweep = {};
const knobs = [
  ["rank_recency_floor", [0, 0.2, 0.35, 0.6, 1]],
  ["rank_recency_half_life_days", [7, 30, 45, 90, 365]],
  ["rank_tf_saturation", [0.5, 1.2, 2.4, 4]],
];
for (const [key, values] of knobs) {
  sweep[key] = values.map((value) => {
    const ranking = resolveSearchRanking({ [key]: value });
    const rows = scenarios.map((scenario) => {
      const ids = currentOrder(db, scenario.term, LIMIT, ranking).ids;
      return { ndcg: dcg(ids, scenario.gold) };
    });
    return { value, ndcgAt5: mean(rows, "ndcg") };
  });
}
console.log(JSON.stringify({ sensitivitySweep: sweep }, null, 2));
db.close();

// A ranking regression should fail loudly rather than quietly ship.
if (report.current.ndcgAt5 < report.legacy.ndcgAt5) {
  console.error("ranking-quality regression: current NDCG@5 is below the legacy ordering");
  process.exitCode = 1;
}
