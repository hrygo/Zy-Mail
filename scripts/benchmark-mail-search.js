#!/usr/bin/env node

import { performance } from "node:perf_hooks";
import { createDatabase } from "../src/db/driver.js";
import {
  createSearchIndexSchema,
  initSchema,
  isFtsAvailable,
  rebuildEmailsFts,
  setSearchIndexStatus,
} from "../src/db/index.js";
import { listEmails } from "../src/webui/services/email-query.js";

function readNumberArg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = Number(process.argv[index + 1]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function percentile(values, ratio) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function seedCorpus(db, size) {
  const insertEmail = db.prepare(`
    INSERT INTO emails(
      subject, from_name, from_addr, to_addr, to_list, date, text_body, direction, has_attachment
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertAttachment = db.prepare(`
    INSERT INTO attachments(email_id, filename, content_summary)
    VALUES (?, ?, ?)
  `);
  const expected = {
    phrase: Math.floor(size / 100),
    allWords: Math.floor(size / 5000),
    recipient: 0,
  };
  const start = Date.UTC(2026, 0, 1);
  const dbTransaction = db.transaction(() => {
    for (let index = 1; index <= size; index += 1) {
      const isOutbound = index % 3 === 0;
      const hasPhrase = index % 100 === 0;
      const hasAllWords = index % 5000 === 0;
      const matchesRecipientQuery = isOutbound && index % 10000 === 9999;
      if (matchesRecipientQuery) expected.recipient += 1;
      const subject = hasAllWords
        ? `项目 ${index} 预算审批 与 最终审核`
        : hasPhrase
          ? `项目 ${index} 预算审批`
          : `项目 ${index} 例行通知`;
      const body = [
        "用于搜索性能测量的合成正文内容。",
        hasPhrase ? "预算审批流程已进入复核阶段。" : "常规同步与归档。",
        hasAllWords ? "最终审核由独立团队完成。" : "无额外审核要求。",
        `mailbox=${index % 977} cohort=${index % 31}`,
      ].join(" ");
      const date = new Date(start + index * 60_000).toISOString();
      const result = insertEmail.run(
        subject,
        `发件人${index % 500}`,
        `sender${index % 500}@example.invalid`,
        `recipient${index % 10000}@example.invalid`,
        JSON.stringify([
          `first${index}@example.invalid`,
          `recipient${index % 10000}@example.invalid`,
        ]),
        date,
        body,
        isOutbound ? "outbound" : "inbound",
        index % 10 === 0 ? 1 : 0,
      );
      if (index % 10000 === 0) {
        insertAttachment.run(
          result.lastInsertRowid,
          `预算审批附件-${index}.pdf`,
          `最终审核摘要 ${index}`,
        );
      }
    }
  });
  dbTransaction();
  return expected;
}

function benchmark(db, iterations) {
  const cases = [
    {
      name: "fts_phrase",
      filters: { keyword: "预算审批", limit: 30 },
      expectedKey: "phrase",
    },
    {
      name: "fts_all_words",
      filters: { keyword: "预算审批 最终审核", keyword_mode: "all_words", limit: 30 },
      expectedKey: "allWords",
    },
    {
      name: "fts_all_words_like_control",
      filters: { keyword: "预算审批 最终审核", keyword_mode: "all_words", forceLikeSearch: true, limit: 30 },
      expectedKey: "allWords",
    },
    {
      name: "like_short_keyword",
      filters: { keyword: "预", limit: 30 },
      expectedKey: null,
    },
    {
      name: "structured_recipient",
      filters: { recipient: "recipient9999@example.invalid", direction: "outbound", limit: 30 },
      expectedKey: "recipient",
    },
  ];
  const results = [];
  for (const testCase of cases) {
    for (let index = 0; index < 3; index += 1) listEmails(db, testCase.filters);
    const durations = [];
    let observed = null;
    let mode = null;
    let degraded = false;
    for (let index = 0; index < iterations; index += 1) {
      const started = performance.now();
      const result = listEmails(db, testCase.filters);
      durations.push(performance.now() - started);
      observed = result.total;
      mode = result.search?.mode || "structured";
      degraded = Boolean(result.search?.degraded);
    }
    results.push({
      name: testCase.name,
      mode,
      degraded,
      p50_ms: round(percentile(durations, 0.5)),
      p95_ms: round(percentile(durations, 0.95)),
      max_ms: round(Math.max(...durations)),
      total: observed,
      expectedTotal: testCase.expectedKey ? undefined : null,
      expectedKey: testCase.expectedKey || null,
    });
  }
  return results;
}

function runSize(size, iterations) {
  const setupStarted = performance.now();
  const db = createDatabase(":memory:");
  initSchema(db);
  const ftsAvailable = createSearchIndexSchema(db) && isFtsAvailable(db);
  const expected = seedCorpus(db, size);
  if (ftsAvailable) {
    rebuildEmailsFts(db);
    setSearchIndexStatus(db, "ready");
  }
  const setupMs = performance.now() - setupStarted;
  const results = benchmark(db, iterations).map((result) => ({
    ...result,
    expectedTotal: result.expectedKey ? expected[result.expectedKey] : result.expectedTotal,
    correct: result.expectedKey ? result.total === expected[result.expectedKey] : null,
  }));
  db.close();
  return { size, ftsAvailable, setup_ms: round(setupMs), results };
}

const sizes = String(process.argv[process.argv.indexOf("--sizes") + 1] || "10000,50000")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isSafeInteger(value) && value > 0);
const iterations = Math.trunc(readNumberArg("--iterations", 15));
const report = {
  generated_at: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  iterations,
  targets: {
    normal_p95_ms: 300,
    ui_update_ms: 500,
    note: "Short LIKE keyword and UI timing are recorded separately and are not claimed against the normal-query target.",
  },
  datasets: sizes.map((size) => runSize(size, iterations)),
};

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
