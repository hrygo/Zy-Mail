import { describe, expect, it } from "vitest";

import {
  compactSearchText,
  matchesAnySearchText,
  matchesSearchText,
} from "./search-text";

describe("compactSearchText", () => {
  it("removes whitespace so spaced and unspaced forms collapse", () => {
    expect(compactSearchText("AI 网关")).toBe(compactSearchText("AI网关"));
  });

  it("strips the full shared whitespace set including NBSP and U+3000", () => {
    expect(compactSearchText("A\u00a0B\u3000C\tD\nE")).toBe("abcde");
  });

  it("is case-insensitive", () => {
    expect(compactSearchText("AI网关")).toBe("ai网关");
  });

  it("handles null and undefined as empty", () => {
    expect(compactSearchText(null)).toBe("");
    expect(compactSearchText(undefined)).toBe("");
  });
});

describe("matchesSearchText", () => {
  it("matches across a whitespace difference in the haystack", () => {
    expect(matchesSearchText("AI 网关 架构", "AI网关")).toBe(true);
  });

  it("matches across a whitespace difference in the query", () => {
    expect(matchesSearchText("AI网关架构", "AI 网关")).toBe(true);
  });

  it("keeps punctuation significant", () => {
    expect(matchesSearchText("rank%needle", "rank need needle")).toBe(false);
  });

  it("treats an empty query as matching everything", () => {
    expect(matchesSearchText("abc", "")).toBe(true);
  });

  it("treats a whitespace-only query as matching everything", () => {
    expect(matchesSearchText("abc", "   \u3000")).toBe(true);
  });
});

describe("matchesAnySearchText", () => {
  it("matches when any field carries the query", () => {
    expect(matchesAnySearchText(["无关", "AI 网关", null], "AI网关")).toBe(true);
  });

  it("does not match when no field carries the query", () => {
    expect(matchesAnySearchText(["无关", null, undefined], "AI网关")).toBe(false);
  });

  it("matches everything for an empty query", () => {
    expect(matchesAnySearchText([null, undefined], "")).toBe(true);
  });
});
