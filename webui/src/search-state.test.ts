import { describe, expect, it } from "vitest";
import {
  createEmptyMailSearchContext,
  isMailSearchContextEffective,
  isGlobalSearchShortcut,
  mailSearchFilterEntries,
  normalizeMailSearchFilters,
  recordRecentMailSearch,
  recordRecentSearch,
  toMailSearchQuery,
} from "./search-state";

describe("mail search state", () => {
  it("creates an empty all-mail context without an unbounded query", () => {
    const context = createEmptyMailSearchContext();

    expect(context.query).toBe("");
    expect(context.keywordMode).toBe("phrase");
    expect(context.filters).toEqual({
      direction: "all",
      level: "all",
      readStatus: "all",
      triageState: "all",
      includeSpam: false,
      hasAttachment: "all",
      since: "",
      until: "",
      sender: "",
      recipient: "",
      cc: "",
    });
    expect(context.page).toBe(1);
    expect(context.pageSize).toBe(30);
    expect(context.sort).toBe("relevance");
    expect(toMailSearchQuery(context)).toEqual({ direction: "all", page: 1, limit: 30, sort: "latest" });
  });

  it("serializes every explicit filter using the mail API names", () => {
    const context = createEmptyMailSearchContext({
      query: "  项目预算  ",
      keywordMode: "all_words",
      page: 3,
      pageSize: 50,
      filters: {
        direction: "inbound",
        level: "P1",
        readStatus: "unread",
        triageState: "open",
        includeSpam: true,
        hasAttachment: "true",
        since: "2026-09-01",
        until: "2026-09-14",
        sender: "Alice",
        recipient: "Bob",
        cc: "Carol",
      },
    });

    expect(toMailSearchQuery(context)).toEqual({
      keyword: "项目预算",
      keyword_mode: "all_words",
      direction: "inbound",
      level: "P1",
      read_status: "unread",
      triage_state: "open",
      include_spam: true,
      has_attachment: "true",
      since: "2026-09-01",
      until: "2026-09-14",
      sender: "Alice",
      recipient: "Bob",
      cc: "Carol",
      page: 3,
      limit: 50,
      sort: "relevance",
    });
  });

  it("distinguishes an effective search from scope-only browsing", () => {
    expect(isMailSearchContextEffective(createEmptyMailSearchContext())).toBe(false);
    expect(isMailSearchContextEffective(createEmptyMailSearchContext({
      filters: { direction: "inbound" },
    }))).toBe(false);
    expect(isMailSearchContextEffective(createEmptyMailSearchContext({
      filters: { direction: "inbound", hasAttachment: "true" },
    }))).toBe(true);
    expect(isMailSearchContextEffective(createEmptyMailSearchContext({ query: "预算" }))).toBe(true);
    expect(isMailSearchContextEffective(createEmptyMailSearchContext({ filters: { includeSpam: true } }))).toBe(false);
    expect(toMailSearchQuery(createEmptyMailSearchContext({
      filters: { direction: "inbound", hasAttachment: "true" },
    })).sort).toBe("latest");
  });

  it("produces removable labels for every applied filter", () => {
    expect(mailSearchFilterEntries(createEmptyMailSearchContext({
      filters: {
        direction: "outbound",
        level: "P1",
        readStatus: "unread",
        triageState: "open",
        includeSpam: true,
        hasAttachment: "true",
        since: "2026-09-01",
        until: "2026-09-14",
        sender: "Alice",
        recipient: "Bob",
        cc: "Carol",
      },
    }).filters)).toEqual([
      { key: "level", label: "优先级 重要" },
      { key: "readStatus", label: "未读" },
      { key: "triageState", label: "待处理" },
      { key: "includeSpam", label: "包含垃圾邮件" },
      { key: "hasAttachment", label: "有附件" },
      { key: "since", label: "开始日期 2026-09-01" },
      { key: "until", label: "结束日期 2026-09-14" },
      { key: "sender", label: "发件人 Alice" },
      { key: "recipient", label: "收件人 Bob" },
      { key: "cc", label: "抄送 Carol" },
    ]);
  });

  it("normalizes unsupported or empty filter values to safe defaults", () => {
    expect(normalizeMailSearchFilters({
      direction: "sideways" as never,
      level: "P9" as never,
      readStatus: "pending" as never,
      triageState: "closed" as never,
      includeSpam: "true" as never,
      hasAttachment: "maybe" as never,
      since: "  ",
      until: undefined,
      sender: "  Alice  ",
      recipient: "  Bob  ",
      cc: "  Carol  ",
    })).toEqual({
      direction: "all",
      level: "all",
      readStatus: "all",
      triageState: "all",
      includeSpam: false,
      hasAttachment: "all",
      since: "",
      until: "",
      sender: "Alice",
      recipient: "Bob",
      cc: "Carol",
    });
  });

  it("keeps only recent non-empty searches and deduplicates case-insensitively", () => {
    expect(recordRecentSearch(["旧查询", "预算"], "  预算  ")).toEqual(["预算", "旧查询"]);
    expect(recordRecentSearch([], "   ")).toEqual([]);
    expect(recordRecentSearch(["a", "b", "c", "d", "e", "f"], "g")).toEqual(["g", "a", "b", "c", "d", "e"]);
  });

  it("records the complete keyword mode contract in recent searches", () => {
    const phrase = createEmptyMailSearchContext({ query: "预算 审核", keywordMode: "phrase" });
    const allWords = createEmptyMailSearchContext({ query: "预算 审核", keywordMode: "all_words" });
    const first = recordRecentMailSearch([], phrase);
    const second = recordRecentMailSearch(first, allWords);
    expect(second).toHaveLength(2);
    expect(second[0].keywordMode).toBe("all_words");
    expect(second[1].keywordMode).toBe("phrase");
    expect(recordRecentMailSearch(second, allWords)).toHaveLength(2);
  });

  it("keeps only the six most recent successful query records", () => {
    let recent = [] as ReturnType<typeof recordRecentMailSearch>;
    for (let index = 1; index <= 7; index += 1) {
      recent = recordRecentMailSearch(recent, createEmptyMailSearchContext({ query: `查询${index}` }));
    }
    expect(recent).toHaveLength(6);
    expect(recent[0].query).toBe("查询7");
    expect(recent.some((record) => record.query === "查询1")).toBe(false);
  });

  it("treats Cmd/Ctrl+/ everywhere and Cmd/Ctrl+K outside editable controls as global search", () => {
    expect(isGlobalSearchShortcut({ key: "/", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: document.body })).toBe(true);
    expect(isGlobalSearchShortcut({ key: "/", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, target: document.createElement("input") })).toBe(true);
    expect(isGlobalSearchShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: document.body })).toBe(true);
    expect(isGlobalSearchShortcut({ key: "K", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, target: document.body })).toBe(true);
    expect(isGlobalSearchShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: document.createElement("input") })).toBe(false);
    expect(isGlobalSearchShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: document.createElement("textarea") })).toBe(false);

    const editor = document.createElement("div");
    Object.defineProperty(editor, "isContentEditable", { value: true });
    expect(isGlobalSearchShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: editor })).toBe(false);
    expect(isGlobalSearchShortcut({ key: "/", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: editor })).toBe(true);
  });
});
