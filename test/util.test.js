import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { parallelLimit, cstDateStr, previousDate, normalizeTimestamp, log, parseDateArgs } = await import("../src/util.js");

describe("parallelLimit", () => {
  it("runs tasks with concurrency limit", async () => {
    let active = 0;
    let maxActive = 0;
    const task = () => new Promise(resolve => {
      active++;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        active--;
        resolve(1);
      }, 10);
    });

    const results = await parallelLimit([task, task, task, task], 2);
    assert.deepEqual(results, [1, 1, 1, 1]);
    assert.equal(maxActive, 2);
  });

  it("handles unhandled task errors gracefully by returning _error", async () => {
    const okTask = () => Promise.resolve("ok");
    const failTask = () => Promise.reject(new Error("fail"));

    // Temporarily stub console.warn to avoid cluttering test output
    const oldWarn = console.warn;
    console.warn = () => {};
    try {
      const results = await parallelLimit([okTask, failTask], 2);
      assert.equal(results[0], "ok");
      assert.ok(results[1] && results[1]._error);
      assert.equal(results[1]._error.message, "fail");
    } finally {
      console.warn = oldWarn;
    }
  });
});

describe("cstDateStr", () => {
  it("formats dates properly into YYYY-MM-DD", () => {
    // 2026-06-10T12:00:00Z UTC -> 2026-06-10T20:00:00 CST
    assert.equal(cstDateStr("2026-06-10T12:00:00Z"), "2026-06-10");
    // 2026-06-10T20:00:00Z UTC -> 2026-06-11T04:00:00 CST
    assert.equal(cstDateStr("2026-06-10T20:00:00Z"), "2026-06-11");
  });
});

describe("previousDate", () => {
  it("subtracts days cleanly across month boundaries", () => {
    assert.equal(previousDate("2026-06-10"), "2026-06-09");
    assert.equal(previousDate("2026-06-01"), "2026-05-31");
    assert.equal(previousDate("2026-01-01"), "2025-12-31");
    assert.equal(previousDate("2026-06-10", 5), "2026-06-05");
  });
});

describe("log", () => {
  it("should output formatted log message", () => {
    let logged = null;
    const oldInfo = console.info;
    console.info = (...args) => { logged = args.join(" "); };
    try {
      log("info", "test message");
      assert.match(logged, /\[\d{2}:\d{2}:\d{2}\] \[INFO\] test message/);
    } finally {
      console.info = oldInfo;
    }
  });
});

describe("normalizeTimestamp", () => {
  it("converts UTC .000Z format to CST +08:00", () => {
    const result = normalizeTimestamp("2026-06-07T14:49:55.000Z");
    assert.equal(result, "2026-06-07T22:49:55.000+08:00");
  });

  it("normalizes CST +08:00 format consistently", () => {
    const result = normalizeTimestamp("2026-06-11T23:55:13+08:00");
    assert.equal(result, "2026-06-11T23:55:13.000+08:00");
  });

  it("handles edge case: CST midnight (UTC 16:00 previous day)", () => {
    // 2026-06-11T00:30:00+08:00 = 2026-06-10T16:30:00Z
    const result = normalizeTimestamp("2026-06-10T16:30:00.000Z");
    assert.equal(result, "2026-06-11T00:30:00.000+08:00");
  });

  it("returns input as-is for null/undefined/empty", () => {
    assert.equal(normalizeTimestamp(null), null);
    assert.equal(normalizeTimestamp(undefined), undefined);
    assert.equal(normalizeTimestamp(""), "");
  });
});

describe("parseDateArgs", () => {
  const TODAY = "2024-06-18";
  it("returns today when --date is absent", () => {
    const r = parseDateArgs([], TODAY);
    assert.equal(r.dateFilter, null);
    assert.equal(r.datePrefix, "20240618");
  });
  it("parses a valid YYYY-MM-DD", () => {
    const r = parseDateArgs(["--date", "2024-06-17"], TODAY);
    assert.equal(r.dateFilter, "2024-06-17");
    assert.equal(r.datePrefix, "20240617");
  });
  it("rejects a flag value after --date (--date --all)", () => {
    const r = parseDateArgs(["--date", "--all"], TODAY);
    assert.equal(r.dateFilter, null);
    assert.equal(r.datePrefix, "20240618");
  });
  it("rejects a malformed date and falls back to today", () => {
    const r = parseDateArgs(["--date", "2024-13-45"], TODAY);
    assert.equal(r.dateFilter, null);
    assert.equal(r.datePrefix, "20240618");
  });
  it("rejects a non-date string", () => {
    const r = parseDateArgs(["--date", "yesterday"], TODAY);
    assert.equal(r.dateFilter, null);
    assert.equal(r.datePrefix, "20240618");
  });
  it("treats --date with no following arg as absent", () => {
    const r = parseDateArgs(["--date"], TODAY);
    assert.equal(r.dateFilter, null);
    assert.equal(r.datePrefix, "20240618");
  });
});
