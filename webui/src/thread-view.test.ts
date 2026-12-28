import { expect, test } from "vitest";
import { cleanSnippet, formatThreadDate, formatThreadTimestamp, participantSummary } from "./thread-view";

test("formats stored mail dates without shifting their declared calendar day", () => {
  expect(formatThreadDate("2026-08-10T23:30:00+08:00")).toBe("8月10日");
  expect(formatThreadTimestamp("2026-08-10T23:30:00+08:00")).toBe("8月10日 23:30");
  expect(formatThreadDate("2026-08-10T18:30:00.000Z")).toBe("8月11日");
  expect(formatThreadTimestamp("2026-08-10T18:30:00.000Z")).toBe("8月11日 02:30");
  expect(formatThreadTimestamp("not-a-date")).toBe("not-a-date");
});

test("summarizes participants and preserves the full count", () => {
  expect(participantSummary([{ name: "张三", email: "a@example.com" }, { name: "李四", email: "b@example.com" }], 5)).toBe("张三、李四等 5 人");
  expect(participantSummary([], 0)).toBe("暂无参与人");
});

test("preserves JSON and code in plain-text snippets", () => {
  expect(cleanSnippet('API response: {"status":"failed","code":500}')).toBe(
    'API response: {"status":"failed","code":500}',
  );
  expect(cleanSnippet("function build() { return { ok: true }; }")).toBe(
    "function build() { return { ok: true }; }",
  );
  expect(cleanSnippet("function identity<T>(value: T): T { return value; }")).toBe(
    "function identity<T>(value: T): T { return value; }",
  );
});
