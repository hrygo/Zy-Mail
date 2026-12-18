import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown } from "../scripts/pipeline/digest-summary.js";

// Minimal valid digest shape (matches buildDigest() output).
function sampleDigest(overrides = {}) {
  return {
    meta: {
      period: "week",
      since: "2026-06-10",
      until: "2026-06-17",
      generated_at: "2026-06-17T03:00:00.000Z",
      source: "tester@example.invalid",
    },
    totals: { total: 10, p0: 3, p1: 4, p2: 3, unclassified: 0, sent: 2 },
    byDay: [
      { day: "2026-06-16", total: 10, p0: 3, p1: 4 },
    ],
    topSenders: [
      { from_addr: "a@example.test", from_name: "张三", total: 5, p0: 2, p1: 1, last_seen: "2026-06-16T10:00:00+08:00" },
    ],
    p0Highlights: [
      { id: 1, subject: "P0 邮件", from_addr: "a@example.test", from_name: "张三", date: "2026-06-16", thread_id: "t1", pending_actions: 1 },
    ],
    p1Highlights: [
      { id: 2, subject: "P1 邮件", from_addr: "b@example.test", from_name: "李四", date: "2026-06-15" },
    ],
    threadClusters: [
      { thread_id: "t1", msg_count: 3, first_date: "2026-06-15", last_date: "2026-06-16", subjects: "主题 || Re: 主题" },
    ],
    actionStats: [
      { status: "done", count: 5, high_priority: 2, overdue: 0 },
      { status: "pending", count: 3, high_priority: 1, overdue: 1 },
    ],
    ...overrides,
  };
}

describe("renderMarkdown — YAML frontmatter", () => {
  it("emits valid YAML frontmatter with all required fields", () => {
    const md = renderMarkdown(sampleDigest());
    assert.match(md, /^---\n/);
    assert.match(md, /type: email-digest-period/);
    assert.match(md, /period: week/);
    assert.match(md, /since: 2026-06-10/);
    assert.match(md, /until: 2026-06-17/);
    assert.match(md, /total: 10/);
    assert.match(md, /p0: 3/);
    assert.match(md, /p1: 4/);
    assert.match(md, /p2: 3/);
    // frontmatter closes before the summary callout
    assert.match(md, /^---\n[\s\S]*?\n---\n/);
  });

  it("includes 邮件 and period label in tags", () => {
    const md = renderMarkdown(sampleDigest());
    assert.match(md, /tags:\n  - 邮件\n  - 周报/);
  });

  it("uses 月报 label for month period", () => {
    const md = renderMarkdown(sampleDigest({
      meta: { ...sampleDigest().meta, period: "month" },
    }));
    assert.match(md, /  - 月报/);
    assert.match(md, /月报 2026-06-10 ~ 2026-06-17/);
  });
});

describe("renderMarkdown — sections", () => {
  it("renders all seven sections when data present", () => {
    const md = renderMarkdown(sampleDigest());
    assert.match(md, /## 📅 每日趋势/);
    assert.match(md, /## 👥 高频发件人/);
    assert.match(md, /## 🔴 P0 焦点/);
    assert.match(md, /## 🟡 P1 关注/);
    assert.match(md, /## 🧵 活跃讨论线程/);
    assert.match(md, /## ✅ 待办闭环/);
  });

  it("summary line includes total counts and sent count", () => {
    const md = renderMarkdown(sampleDigest());
    assert.match(md, /共 10 封（P0:3 P1:4 P2:3），已发送 2 封/);
  });

  it("shows pending action count tag on P0 highlights", () => {
    const md = renderMarkdown(sampleDigest());
    assert.match(md, /⏫1待办/);
  });
});

describe("renderMarkdown — action item closure stats", () => {
  it("computes completion rate as done/(done+pending), excluding skipped", () => {
    const md = renderMarkdown(sampleDigest());
    // done=5, pending=3 → active total=8, rate = 5/8 = 63%
    assert.match(md, /已完成：5 条（完成率 63%）/);
    assert.match(md, /待处理：3 条（其中 1 条已逾期）/);
  });

  it("reports 100% completion when only done+skipped (no pending)", () => {
    const md = renderMarkdown(sampleDigest({
      actionStats: [
        { status: "done", count: 5, high_priority: 0, overdue: 0 },
        { status: "skipped", count: 2, high_priority: 0, overdue: 0 },
      ],
    }));
    assert.match(md, /已完成：5 条（完成率 100%）/);
    assert.match(md, /已跳过：2 条/);
  });

  it("handles zero action items gracefully (no closure section)", () => {
    const md = renderMarkdown(sampleDigest({ actionStats: [] }));
    assert.doesNotMatch(md, /## ✅ 待办闭环/);
  });

  it("reports overdue count in pending line", () => {
    const md = renderMarkdown(sampleDigest({
      actionStats: [
        { status: "done", count: 2, high_priority: 0, overdue: 0 },
        { status: "pending", count: 4, high_priority: 0, overdue: 2 },
      ],
    }));
    assert.match(md, /待处理：4 条（其中 2 条已逾期）/);
  });
});

describe("renderMarkdown — empty / edge cases", () => {
  it("handles zero emails without throwing", () => {
    const md = renderMarkdown(sampleDigest({
      totals: { total: 0, p0: 0, p1: 0, p2: 0, unclassified: 0, sent: 0 },
      byDay: [],
      topSenders: [],
      p0Highlights: [],
      p1Highlights: [],
      threadClusters: [],
      actionStats: [],
    }));
    assert.match(md, /共 0 封/);
    // No data sections should be omitted, not rendered empty
    assert.doesNotMatch(md, /## 📅 每日趋势/);
    assert.doesNotMatch(md, /## 👥 高频发件人/);
    assert.doesNotMatch(md, /## 🔴 P0 焦点/);
  });

  it("truncates long P0/P1 lists with 'and others' marker", () => {
    const manyP0 = Array.from({ length: 25 }, (_, i) => ({
      id: i, subject: `P0-${i}`, from_addr: "x@example.test", from_name: "发件人", date: "2026-06-16", pending_actions: 0,
    }));
    const md = renderMarkdown(sampleDigest({ p0Highlights: manyP0 }));
    assert.match(md, /及其他 15 封/);
  });

  it("custom period uses 周期摘要 label", () => {
    const md = renderMarkdown(sampleDigest({
      meta: { ...sampleDigest().meta, period: "custom" },
    }));
    assert.match(md, /周期摘要 2026-06-10 ~ 2026-06-17/);
    assert.match(md, /  - 周期摘要/);
  });
});
