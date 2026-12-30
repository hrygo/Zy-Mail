import React, { act, useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { KnowledgeLibrary } from "./KnowledgeLibrary";
import { documentFromMarkdown, documentToMarkdown } from "./knowledge-patch";
import { WorkspaceApi, WorkspaceApiError } from "./api";
import {
  KnowledgeDocument,
  KnowledgeReadItem,
  KnowledgeReadResult,
  KnowledgeSearchResult,
  KnowledgeState,
  KnowledgeSummary,
} from "./types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function RoutedLibrary({ api, initialEntryId }: { api: WorkspaceApi; initialEntryId: string | null }) {
  const [entryId, setEntryId] = useState(initialEntryId);
  const selectionChanges = useRef(0);
  const selectEntry = useCallback((id: string | null) => {
    if (++selectionChanges.current > 8) throw new Error("Knowledge selection did not settle");
    setEntryId(id);
  }, []);

  return (
    <div data-route-entry={entryId ?? ""}>
      <KnowledgeLibrary api={api} openEntryId={entryId} onSelectEntry={selectEntry} />
    </div>
  );
}

async function mount(api: Partial<WorkspaceApi>, options: { controlled?: boolean; openEntryId?: string | null } = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const { controlled, openEntryId = null } = options;
  await act(async () => root?.render(controlled
    ? <RoutedLibrary api={api as WorkspaceApi} initialEntryId={openEntryId} />
    : <KnowledgeLibrary api={api as WorkspaceApi} openEntryId={openEntryId} />));
  await flush();
}

function routeEntry() {
  return container?.querySelector("[data-route-entry]")?.getAttribute("data-route-entry");
}

function text() {
  return container?.textContent || "";
}

/** Only the detail pane, so "is the right entry open" is answerable. */
function detailText() {
  return container?.querySelector(".workspace-detail")?.textContent || "";
}

/**
 * Match a control by its accessible name.
 *
 * `aria-label` first, because a row whose visible text is
 * "subject + sender + date" is announced as one long string, and a test that
 * depends on that concatenation is a test that breaks the day somebody adds an
 * icon.
 */
function button(label: string): HTMLButtonElement | undefined {
  const nodes = Array.from(container?.querySelectorAll("button") || []);
  return nodes.find((node) => node.getAttribute("aria-label") === label)
    ?? nodes.find((node) => node.textContent?.trim() === label);
}

function click(label: string) {
  const node = button(label);
  if (!node) throw new Error(`no button labelled ${label}; saw: ${Array.from(container?.querySelectorAll("button") || [], (n) => n.textContent?.trim()).join(" | ")}`);
  return act(async () => {
    node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const prototype = element instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : element instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function field(id: string): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  const node = container?.querySelector(`#${id}`);
  if (!node) throw new Error(`no field #${id}`);
  return node as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
}

// --- fixtures -------------------------------------------------------------

function summaryOf(entryId: string, title: string, overrides: Partial<KnowledgeSummary> = {}): KnowledgeSummary {
  return {
    entry_id: entryId,
    revision_id: `kr_${entryId.slice(3)}`,
    version: 1,
    title,
    claim: `${title}的结论`,
    kind: "fact",
    status: "active",
    sensitivity: "normal",
    updated_at: "2026-09-05T08:00:00+08:00",
    review_due: false,
    source_count: 0,
    matched_fields: [],
    warnings: [],
    ...overrides,
  };
}

function stateOf(overrides: Partial<KnowledgeState> = {}): KnowledgeState {
  return {
    schema_version: 1,
    scope_id: "personal",
    kind: "fact",
    status: "active",
    identity_key: null,
    sensitivity: "normal",
    tags: [],
    verified_at: null,
    review_due_at: null,
    valid_until: null,
    merged_into_id: null,
    recipient_group: null,
    origin: {},
    ...overrides,
  };
}

function documentOf(...texts: string[]): KnowledgeDocument {
  return {
    schema_version: 1,
    blocks: texts.map((value, index) => ({
      id: `bk_${index + 1}`,
      kind: "paragraph" as const,
      text: value,
      citation_ids: [],
    })),
  };
}

function documentItem(
  entry: KnowledgeSummary,
  overrides: {
    document?: KnowledgeDocument;
    citations?: KnowledgeReadResult["items"] extends never ? never : Array<{ id: string; excerpt: string; source_version_id: string }>;
    state?: KnowledgeState;
    truncated?: boolean;
    warnings?: string[];
  } = {},
): KnowledgeReadItem {
  return {
    view: "document",
    summary: entry,
    document: overrides.document ?? documentOf("正文内容"),
    citations: (overrides.citations ?? []) as never,
    truncated: overrides.truncated ?? false,
    next_cursor: null,
    content_hash: "sha256:aa",
    warnings: overrides.warnings ?? [],
    state: overrides.state ?? stateOf(),
    current_revision_id: entry.revision_id,
  };
}

function searchResult(
  items: KnowledgeSummary[],
  nextCursor: string | null = null,
  overrides: Partial<KnowledgeSearchResult> = {},
): KnowledgeSearchResult {
  return {
    schema_version: 2,
    items,
    next_cursor: nextCursor,
    search_complete: nextCursor === null,
    coverage: "complete",
    warnings: [],
    ...overrides,
  };
}

function readResult(items: KnowledgeReadItem[]): KnowledgeReadResult {
  return { schema_version: 2, items, returned_chars: 100 };
}

// --- the three scenarios the task names ----------------------------------

test("100 entries: paging reaches the last one and keeps the earlier ones", async () => {
  const all = Array.from({ length: 100 }, (_, index) =>
    summaryOf(`kn_entry_${String(index).padStart(4, "0")}`, `结论 ${index + 1}`),
  );
  const knowledgeSearch = vi.fn().mockImplementation(async (input: { cursor?: string | null }) =>
    searchResult(all.slice(0, 50), "cursor-page-2"),
  );
  // The second call answers with the rest. If the panel replaced its list
  // instead of appending, item 1 would disappear and this would still "work".
  knowledgeSearch.mockImplementationOnce(async () => searchResult(all.slice(0, 50), "cursor-page-2"));
  knowledgeSearch.mockImplementationOnce(async () => searchResult(all.slice(50, 100), null));

  await mount({
    knowledgeSearch,
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(all[0])])),
  });

  expect(knowledgeSearch).toHaveBeenCalledTimes(1);
  expect(container?.querySelectorAll('[role="option"]')).toHaveLength(50);
  expect(text()).toContain("结论 1");
  expect(text()).toContain("结论 50");
  expect(text()).not.toContain("结论 51");

  await click("加载更多（已显示 50 条）");

  expect(knowledgeSearch).toHaveBeenCalledTimes(2);
  // The cursor from page one is what page two asked for; otherwise "load more"
  // is just "load the first page again".
  expect(knowledgeSearch.mock.calls[1]?.[0]).toMatchObject({ cursor: "cursor-page-2" });
  expect(container?.querySelectorAll('[role="option"]')).toHaveLength(100);
  expect(text()).toContain("结论 1");
  expect(text()).toContain("结论 51");
  expect(text()).toContain("结论 100");
  // Nothing left to ask for, so the affordance goes away rather than looping.
  expect(button("加载更多（已显示 100 条）")).toBeUndefined();
});

test("an empty library can be filled by hand, without typing an internal id", async () => {
  const entry = summaryOf("kn_new_entry", "手写结论");
  const knowledgeRead = vi.fn().mockResolvedValue(readResult([documentItem(entry)]));
  const knowledgeWrite = vi.fn().mockResolvedValue({
    schema_version: 2,
    results: [{
      operation_id: "op_created_one",
      request_id: "req_whatever",
      outcome: "created",
      entry_id: "kn_new_entry",
      revision_id: "kr_new_entry",
      version: 1,
      changed_fields: [],
      index_state: "current",
      warnings: [],
    }],
    side_effects: {},
  });
  const knowledgeSearch = vi.fn()
    .mockResolvedValueOnce(searchResult([]))
    .mockResolvedValue(searchResult([entry]));
  const mailSearch = vi.fn().mockResolvedValue({
    count: 1,
    total: 1,
    page: 1,
    pageCount: 1,
    limit: 20,
    results: [{
      id: 42,
      api_mid: "mid-from-the-row",
      subject: "关于发布窗口的邮件",
      from_addr: "sender@example.test",
      date: "2026-09-05T08:00:00+08:00",
      snippet: "发布只在工作日进行。",
    }],
  });

  await mount({
    knowledgeSearch,
    knowledgeRead,
    knowledgeWrite,
    mailSearch,
  }, { controlled: true });

  expect(text()).toContain("还没有知识");
  await click("新建知识");

  await act(async () => {
    setValue(field("knowledge-editor-entry-title"), "手写结论");
    setValue(field("knowledge-editor-body"), "是什么\n\n适用范围");
  });

  // A citation is picked from a message the person can see. The api_mid
  // travels with the row; nothing asks them to type one.
  await click("从邮件选取引用");
  await act(async () => {
    setValue(field("knowledge-citation-picker"), "发布窗口");
  });
  await click("查找");
  await click("引用 关于发布窗口的邮件");

  expect(text()).toContain("发布只在工作日进行。");

  await act(async () => {
    field("knowledge-editor-entry-title").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();

  expect(knowledgeWrite).toHaveBeenCalledTimes(1);
  const command = knowledgeWrite.mock.calls[0]?.[0]?.commands?.[0];
  expect(command).toMatchObject({
    action: "create",
    scope_id: "personal",
    title: "手写结论",
    kind: "fact",
    // A person filling in a form is not an agent.
    capture_context: { mode: "human" },
  });
  expect(command.citations[0].source_ref.locator.api_mid).toBe("mid-from-the-row");
  expect(command.document.blocks.map((block: { kind: string }) => block.kind)).toEqual(["paragraph", "paragraph"]);
  expect(text()).toContain("已创建知识条目。");
  expect(routeEntry()).toBe(entry.entry_id);
  expect(detailText()).toContain("正文内容");
  expect(knowledgeRead).toHaveBeenCalledWith({ items: [{ entry_id: entry.entry_id, view: "document" }] }, expect.any(AbortSignal));
  const readCount = knowledgeRead.mock.calls.length;
  expect(readCount).toBeLessThanOrEqual(2);
  await flush();
  expect(knowledgeRead).toHaveBeenCalledTimes(readCount);
});

test.each([
  { list: "first page", items: [summaryOf("kn_first", "首屏条目")], cursor: "next-page" },
  { list: "empty active list", items: [], cursor: null },
])("keeps an explicit knowledge entry outside the $list", async ({ items, cursor }) => {
  const entry = summaryOf("kn_linked", "指定知识");
  const knowledgeRead = vi.fn().mockImplementation(async (input: { items: [{ entry_id: string }] }) => {
    const requested = input.items[0].entry_id;
    const summary = requested === entry.entry_id ? entry : items.find((item) => item.entry_id === requested);
    return readResult(summary ? [documentItem(summary, { document: documentOf(summary.title + "正文") })] : []);
  });
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult(items, cursor)),
    knowledgeRead,
  }, { controlled: true, openEntryId: entry.entry_id });

  expect(routeEntry()).toBe(entry.entry_id);
  expect(detailText()).toContain("指定知识正文");
  expect(knowledgeRead.mock.calls.map(([input]) => input.items[0].entry_id)).toEqual([entry.entry_id]);
});

test("a citation opens its source, and a missing one says so without pretending", async () => {
  const entry = summaryOf("kn_cited_entry", "有引用的结论", { source_count: 2 });
  const citation = { id: "ct_1", excerpt: "发布只在工作日进行。", source_version_id: "sv_one", selector: { type: "line_range" as const, start_line: 12, end_line: 18 } };
  const knowledgeRead = vi.fn().mockImplementation(async (input: { items: Array<Record<string, unknown>> }) => {
    const item = input.items[0];
    if (item.view === "source") {
      return readResult([{
        view: "source",
        source_version_id: "sv_one",
        source_kind: "email",
        // The whole point: the bytes are gone, and the panel has to say that
        // rather than showing an empty box that reads like "no content".
        verification: "missing",
        display_name: "关于发布窗口的邮件",
        text: "",
        truncated: false,
        next_cursor: null,
        warnings: [],
      }]);
    }
    return readResult([documentItem(entry, { citations: [citation, { id: "ct_2", excerpt: "第二处依据。", source_version_id: "sv_two" }] })]);
  });

  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead,
  });

  await click("查看来源");

  expect(knowledgeRead).toHaveBeenCalledWith(
    { items: [{ source_version_id: "sv_one", view: "source" }] },
    expect.anything(),
  );
  // Where the excerpt sits inside the source, stated rather than implied.
  expect(text()).toContain("第 12–18 行");
  expect(text()).toContain("发布只在工作日进行。");
  // Missing is its own answer, and it does not retract the excerpt.
  expect(text()).toContain("来源正文已不可用");
  expect(text()).toContain("来源缺失");
  expect(text()).toContain("发布只在工作日进行。");
  // And it is not dressed up as an error.
  expect(container?.querySelector('[data-workspace-state="error"]')).toBeNull();

  await click("关闭来源");
  expect(text()).not.toContain("来源正文已不可用");
});

// --- the behaviours the task also asks for -------------------------------

test("a slow earlier read never overwrites a newer one", async () => {
  const first = summaryOf("kn_slow_entry", "慢的条目");
  const second = summaryOf("kn_fast_entry", "快的条目");
  const slow = deferred<KnowledgeReadResult>();
  const knowledgeRead = vi.fn().mockImplementation(async (input: { items: Array<{ entry_id: string }> }) => {
    if (input.items[0].entry_id === first.entry_id) return slow.promise;
    return readResult([documentItem(second)]);
  });

  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([first, second])),
    knowledgeRead,
  });
  await flush();

  // Select the slow entry, then move to the fast one before it answers.
  await act(async () => {
    const options = Array.from(container?.querySelectorAll('[role="option"]') || []) as HTMLElement[];
    options[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
  await act(async () => {
    const options = Array.from(container?.querySelectorAll('[role="option"]') || []) as HTMLElement[];
    options[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();
  expect(detailText()).toContain("快的条目");

  // The first request finally lands. It is stale, and must be ignored.
  await act(async () => {
    slow.resolve(readResult([documentItem(first)]));
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();

  // Scoped to the detail pane on purpose: the list still shows both rows, and
  // asserting on the whole panel would pass whether or not the stale read was
  // discarded.
  expect(detailText()).toContain("快的条目");
  expect(detailText()).not.toContain("慢的条目");
});

test("an error row from knowledge_read is a refusal, not a failed panel", async () => {
  const entry = summaryOf("kn_hidden_entry", "看不到的条目");
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: vi.fn().mockResolvedValue(readResult([{
      view: "error",
      error: { code: "OBJECT_NOT_AVAILABLE", message: "Knowledge object is not available", retryable: false, next_action: "none", details: {} },
    }])),
  });
  await flush();

  // The row is still listed -- the person can see that something is there --
  // but opening it says it cannot be read, rather than rendering a blank pane
  // that looks like an entry with no content.
  expect(text()).toContain("看不到的条目");
  expect(text()).toContain("Knowledge object is not available");
});

test("a revise sends only what changed", async () => {
  const entry = summaryOf("kn_edit_entry", "原标题", { source_count: 1 });
  const knowledgeWrite = vi.fn().mockResolvedValue({
    schema_version: 2,
    results: [{
      operation_id: "op_revised",
      request_id: "req_revised",
      outcome: "revised",
      entry_id: entry.entry_id,
      revision_id: "kr_new_revision",
      version: 2,
      changed_fields: ["title"],
      index_state: "current",
      warnings: [],
    }],
    side_effects: {},
  });

  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(entry, {
      citations: [{ id: "ct_keep", excerpt: "原有引用", source_version_id: "sv_keep" }],
      state: stateOf({ sensitivity: "sensitive" }),
    })])),
    knowledgeWrite,
  });
  await flush();

  await click("修订");
  await act(async () => {
    setValue(field("knowledge-editor-entry-title"), "改过的标题");
  });
  await act(async () => {
    field("knowledge-editor-entry-title").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();

  const command = knowledgeWrite.mock.calls[0]?.[0]?.commands?.[0];
  expect(command.action).toBe("revise");
  expect(command.expected_revision_id).toBe(entry.revision_id);
  expect(command.patch.title).toBe("改过的标题");
  // The existing citation is not re-sent. Re-sending it would be a second,
  // probably stale, claim about what this entry cites.
  expect(command.patch.citations).toBeUndefined();
  // And the entry's own sensitivity is not something a title edit may lower.
  expect(command.patch.sensitivity).toBeUndefined();
});

test("a restricted entry cannot be edited down to a weaker sensitivity", async () => {
  // The service refuses to lower sensitivity, and so does this editor. The
  // second refusal is the one worth testing: a control that offers a choice it
  // will then reject teaches the person the store is inconsistent. Both the
  // option and the handler are checked, because either one alone leaves a path
  // through.
  const entry = summaryOf("kn_restricted_entry", "受限结论", { sensitivity: "restricted" });
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(entry, {
      state: stateOf({ sensitivity: "restricted" }),
    })])),
    knowledgeWrite: vi.fn(),
  });
  await flush();

  await click("修订");
  const select = field("knowledge-editor-sensitivity") as HTMLSelectElement;

  const lowerOptions = Array.from(select.options).filter((option) => option.value !== "restricted");
  expect(lowerOptions.length).toBeGreaterThan(0);
  for (const option of lowerOptions) {
    expect(option.disabled).toBe(true);
  }
  expect(select.value).toBe("restricted");

  // Forcing the value past the guard anyway -- what a script or a stale
  // bookmarked form would do -- must not move the editor's own state.
  await act(async () => {
    setValue(select, "normal");
  });
  expect((field("knowledge-editor-sensitivity") as HTMLSelectElement).value).toBe("restricted");
});

test("status and kind filters each change what is asked for without an in-page search box", async () => {
  const knowledgeSearch = vi.fn().mockResolvedValue(searchResult([]));
  await mount({ knowledgeSearch, knowledgeRead: vi.fn() });

  const empty = knowledgeSearch.mock.calls[0]?.[0];
  expect(empty).toMatchObject({ purpose: "browse", status: ["active"] });
  expect(container?.querySelector('input[type="search"]')).toBeNull();
  expect(container?.querySelector("form[role=search]")).toBeNull();

  await click("类型");
  await act(async () => {
    setValue(field("knowledge-kind-filter"), "rule");
  });
  await flush();
  expect(knowledgeSearch.mock.calls[1]?.[0]).toMatchObject({ purpose: "browse", kinds: ["rule"] });

  await act(async () => {
    setValue(field("knowledge-status-filter"), "archived");
  });
  await flush();
  expect(knowledgeSearch.mock.calls[2]?.[0]).toMatchObject({ purpose: "browse", status: ["archived"] });
});

test("a budget-limited search says it is incomplete instead of implying it is all", async () => {
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([summaryOf("kn_partial", "部分结果")], null, {
      coverage: "budget_limited",
    })),
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(summaryOf("kn_partial", "部分结果"))])),
  });

  expect(text()).toContain("检索结果可能不完整");
  expect(text()).toContain("不是全部");
});

test("markdown and document blocks survive a round trip", () => {
  const markdown = "# 标题\n\n普通段落\n\n> 引用一句\n\n- 列表项一\n- 列表项二\n\n```\n代码块\n```";
  const document = documentFromMarkdown(markdown);
  expect(document.blocks.map((block) => block.kind)).toEqual([
    "heading", "paragraph", "quote", "list_item", "list_item", "code",
  ]);
  expect(documentToMarkdown(document)).toBe(markdown);
});

test("a failed write is reported rather than shown as a save", async () => {
  const entry = summaryOf("kn_conflict_entry", "会冲突的条目");
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(entry)])),
    knowledgeWrite: vi.fn().mockResolvedValue({
      schema_version: 2,
      results: [{
        operation_id: null,
        request_id: "req_conflict",
        outcome: "failed",
        error: { code: "REVISION_CONFLICT", message: "Revision is not the current one", retryable: false, next_action: "read_current_and_rebase", details: {} },
      }],
      side_effects: {},
    }),
  });
  await flush();

  await click("修订");
  // The title is changed first on purpose. An editor that sends only what
  // changed refuses to submit an untouched form at all -- there is nothing to
  // write -- so submitting nothing no longer reaches the server, and this case
  // would be testing a guard instead of the conflict.
  await act(async () => {
    setValue(field("knowledge-editor-entry-title"), "改过的标题");
  });
  await act(async () => {
    field("knowledge-editor-entry-title").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();

  expect(text()).toContain("Revision is not the current one");
  expect(text()).not.toContain("已保存修订。");
});

test("the api surface refuses a create it could not identify, instead of guessing", async () => {
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([])),
    knowledgeRead: vi.fn(),
    mailSearch: vi.fn().mockResolvedValue({
      count: 1, total: 1, page: 1, pageCount: 1, limit: 20,
      // A message with no api_mid cannot be cited, and the panel says so
      // instead of sending a citation with a blank locator.
      results: [{ id: 7, subject: "没有标识的邮件", date: "2026-09-05T08:00:00+08:00" }],
    }),
  });

  await click("新建知识");
  await act(async () => {
    setValue(field("knowledge-editor-entry-title"), "手写结论");
  });
  await click("从邮件选取引用");
  await act(async () => {
    setValue(field("knowledge-citation-picker"), "没有标识");
  });
  await click("查找");

  // The row is offered -- the person can see the mail they meant -- but it
  // cannot be cited, so the control is disabled rather than accepting a click
  // that would post a citation with an empty locator.
  const row = document.querySelector<HTMLButtonElement>('[aria-label="引用 没有标识的邮件"]');
  expect(row).not.toBeNull();
  expect(row?.disabled).toBe(true);
  expect(text()).not.toContain("来源已添加");
});

test("an api failure surfaces with its request id", async () => {
  await mount({
    knowledgeSearch: vi.fn().mockRejectedValue(
      new WorkspaceApiError("COMMAND_FAILED", "知识库暂时不可用", 500, "req_trace_1234", true),
    ),
    knowledgeRead: vi.fn(),
  });
  await flush();

  expect(text()).toContain("知识库暂时不可用");
  expect(text()).toContain("req_trace_1234");
});

// --- T17: correcting, conflicting, and the operations that are not edits ----

test("a conflict keeps the draft and shows what it is being written on top of", async () => {
  const entry = summaryOf("kn_contested", "两人同时编辑");
  const knowledgeRead = vi.fn().mockResolvedValue(readResult([documentItem(entry)]));
  const knowledgeReadLater = vi.fn().mockResolvedValue(readResult([documentItem(
    summaryOf("kn_contested", "别人改过的标题", { claim: "别人写下的结论" }),
    { state: stateOf({ sensitivity: "sensitive" }) },
  )]));
  const knowledgeWrite = vi.fn().mockResolvedValue({
    schema_version: 2,
    results: [{
      operation_id: null,
      request_id: "req_conflicted",
      outcome: "failed",
      error: {
        code: "REVISION_CONFLICT",
        message: "Revision is not the current one",
        retryable: false,
        next_action: "read_current_and_rebase",
        details: { current_revision_id: "kr_theirs" },
      },
    }],
    side_effects: {},
  });

  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: knowledgeRead.mockImplementationOnce(() => knowledgeRead()),
    knowledgeWrite,
  });
  // The second read -- the one the conflict triggers -- answers with what is
  // stored now rather than with what the editor was opened on.
  knowledgeRead.mockImplementationOnce(() => knowledgeReadLater());

  await click("修订");
  await act(async () => {
    setValue(field("knowledge-editor-entry-title"), "我的新标题");
  });
  await act(async () => {
    field("knowledge-editor-entry-title").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();

  // The refusal is on screen, and so is what it collided with.
  expect(text()).toContain("Revision is not the current one");
  expect(text()).toContain("这条知识已被其他窗口修改");
  expect(text()).toContain("别人改过的标题");
  expect(text()).toContain("别人写下的结论");
  // And the draft is still there. Losing what the person typed is the one
  // outcome a conflict must never have.
  expect((field("knowledge-editor-entry-title") as HTMLInputElement).value).toBe("我的新标题");
  expect(text()).not.toContain("已保存修订。");
});

test("a retry after a failed save reuses the request id, so the store sees one command", async () => {
  const knowledgeWrite = vi.fn()
    .mockRejectedValueOnce(new Error("network down"))
    .mockResolvedValueOnce({
      schema_version: 2,
      results: [{
        operation_id: "op_one",
        request_id: "req_x",
        outcome: "created",
        entry_id: "kn_retry",
        revision_id: "kr_retry",
        version: 1,
        changed_fields: [],
        index_state: "current",
        warnings: [],
        summary: summaryOf("kn_retry", "手写结论"),
      }],
      side_effects: {},
    });

  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([])),
    // The successful retry selects the new entry, which makes the panel read it
    // back -- so this mock has to answer rather than return nothing.
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(summaryOf("kn_retry", "手写结论"))])),
    knowledgeWrite,
  });

  await click("新建知识");
  await act(async () => {
    setValue(field("knowledge-editor-entry-title"), "手写结论");
  });

  const submit = () => act(async () => {
    field("knowledge-editor-entry-title").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });

  await submit();
  await flush();
  expect(knowledgeWrite).toHaveBeenCalledTimes(1);
  expect(text()).toContain("network down");

  // Same content, second press. A new request id here would be a second
  // command, and the conclusion would be written twice.
  await submit();
  await flush();

  expect(knowledgeWrite).toHaveBeenCalledTimes(2);
  const firstId = knowledgeWrite.mock.calls[0]?.[0]?.commands?.[0]?.request_id;
  const secondId = knowledgeWrite.mock.calls[1]?.[0]?.commands?.[0]?.request_id;
  expect(secondId).toBe(firstId);
});

test("archiving asks first, and refuses without a reason", async () => {
  const entry = summaryOf("kn_to_archive", "要归档的条目");
  const knowledgeWrite = vi.fn();
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(entry)])),
    knowledgeWrite,
  });
  await flush();

  // One click on 归档 opens the decision. It does not perform it.
  await click("归档");
  expect(knowledgeWrite).not.toHaveBeenCalled();
  expect(text()).toContain("确认归档");
  expect(text()).toContain("归档后这条知识不再参与检索");

  // Confirming without a reason is refused: the reason is what the decision
  // will be read back as, six months from now, by somebody else.
  await click("确认执行");
  await flush();
  expect(knowledgeWrite).not.toHaveBeenCalled();
  expect(text()).toContain("请填写原因");

  await act(async () => {
    setValue(field("knowledge-action-reason"), "流程已变更，这条结论不再成立");
  });
  await click("确认执行");
  await flush();

  const command = knowledgeWrite.mock.calls[0]?.[0]?.commands?.[0];
  expect(command.action).toBe("archive");
  expect(command.entry_id).toBe(entry.entry_id);
  expect(command.expected_revision_id).toBe(entry.revision_id);
  expect(command.reason).toBe("流程已变更，这条结论不再成立");
});

test("a cancelled decision sends nothing at all", async () => {
  const entry = summaryOf("kn_cancel", "不改了");
  const knowledgeWrite = vi.fn();
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(entry)])),
    knowledgeWrite,
  });
  await flush();

  await click("归档");
  await click("取消");
  await flush();
  expect(knowledgeWrite).not.toHaveBeenCalled();
  expect(text()).not.toContain("确认归档");
});

// --- KN-001 ~ KN-009 regression coverage -----------------------------------

test("KN-001 & KN-003: editor uses generic placeholder, hides recipient_group on create, and kind filter supports recipient_group", async () => {
  const knowledgeSearch = vi.fn().mockResolvedValue(searchResult([]));
  await mount({ knowledgeSearch, knowledgeRead: vi.fn() });

  await click("类型");
  const filterSelect = field("knowledge-kind-filter") as HTMLSelectElement;
  expect(Array.from(filterSelect.options).map((option) => option.value)).toContain("recipient_group");

  await click("新建知识");
  const titleInput = field("knowledge-editor-entry-title") as HTMLInputElement;
  expect(titleInput.placeholder).toContain("核心服务发布前");
  const kindSelect = field("knowledge-editor-kind") as HTMLSelectElement;
  expect(Array.from(kindSelect.options).map((option) => option.value)).not.toContain("recipient_group");
});

test("KN-002: creating with uncited quote markdown downgrades quote block instead of failing 422, and binds first citation when present", async () => {
  const knowledgeWrite = vi.fn()
    .mockResolvedValueOnce({
      schema_version: 2,
      results: [{
        operation_id: "op_q1",
        request_id: "req_q1",
        outcome: "created",
        entry_id: "kn_quote_plain",
        revision_id: "kr_q1",
        version: 1,
        changed_fields: [],
        index_state: "current",
        warnings: [],
        summary: summaryOf("kn_quote_plain", "无引用引用块"),
      }],
      side_effects: {},
    })
    .mockResolvedValueOnce({
      schema_version: 2,
      results: [{
        operation_id: "op_q2",
        request_id: "req_q2",
        outcome: "created",
        entry_id: "kn_quote_cited",
        revision_id: "kr_q2",
        version: 1,
        changed_fields: [],
        index_state: "current",
        warnings: [],
        summary: summaryOf("kn_quote_cited", "带引用引用块"),
      }],
      side_effects: {},
    });

  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([])),
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(summaryOf("kn_quote_plain", "无引用引用块"))])),
    knowledgeWrite,
    mailSearch: vi.fn().mockResolvedValue({
      count: 1, total: 1, page: 1, pageCount: 1, limit: 20,
      results: [{ id: 88, api_mid: "mid-quote-88", subject: "变更评审纪要", from_addr: "ops@example.test", date: "2026-09-05T08:00:00+08:00", snippet: "紧急修复须审批" }],
    }),
  });

  // Case 1: uncited quote -> downgraded to paragraph preserving "> "
  await click("新建知识");
  await act(async () => {
    setValue(field("knowledge-editor-entry-title"), "无引用引用块");
    setValue(field("knowledge-editor-body"), "> 紧急修复须审批");
  });
  await act(async () => {
    field("knowledge-editor-entry-title").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();

  const firstBlocks = knowledgeWrite.mock.calls[0]?.[0]?.commands?.[0]?.document?.blocks;
  expect(firstBlocks).toHaveLength(1);
  expect(firstBlocks[0]).toMatchObject({ kind: "paragraph", text: "> 紧急修复须审批", citation_ids: [] });

  // Case 2: quote with citation -> keeps kind="quote" and binds first citation id
  await click("新建知识");
  await act(async () => {
    setValue(field("knowledge-editor-entry-title"), "带引用引用块");
    setValue(field("knowledge-editor-body"), "> 紧急修复须审批");
  });
  await click("从邮件选取引用");
  await act(async () => {
    setValue(field("knowledge-citation-picker"), "变更评审");
  });
  await click("查找");
  await click("引用 变更评审纪要");
  await act(async () => {
    field("knowledge-editor-entry-title").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();

  const secondCmd = knowledgeWrite.mock.calls[1]?.[0]?.commands?.[0];
  expect(secondCmd.document.blocks[0].kind).toBe("quote");
  expect(secondCmd.document.blocks[0].citation_ids).toEqual([secondCmd.citations[0].id]);
});

test("KN-004: merge loads target document, sends real into_expected_revision_id and merged replacement, then selects target", async () => {
  const source = summaryOf("kn_source", "来源规则", { source_count: 1 });
  const target = summaryOf("kn_target", "目标规则", { source_count: 1 });
  const sourceDoc = documentItem(source, {
    document: {
      schema_version: 1,
      blocks: [
        { id: "bk_s1", kind: "quote", text: "来源引用原文", citation_ids: ["ct_s1"] },
        { id: "bk_s2", kind: "paragraph", text: "来源补充说明", citation_ids: [] },
      ],
    },
    citations: [
      { id: "ct_s1", excerpt: "共享摘录", source_version_id: "sv_shared" },
      { id: "ct_s2", excerpt: "来源独有摘录", source_version_id: "sv_source" },
    ],
  });
  const targetDoc = documentItem(target, {
    document: {
      schema_version: 1,
      blocks: [{ id: "bk_t1", kind: "paragraph", text: "目标已有正文", citation_ids: ["ct_t1"] }],
    },
    citations: [{ id: "ct_t1", excerpt: "共享摘录", source_version_id: "sv_shared" }],
  });
  const knowledgeWrite = vi.fn().mockResolvedValue({
    schema_version: 2,
    results: [{
      operation_id: "op_merge",
      request_id: "req_merge",
      outcome: "merged",
      entry_id: source.entry_id,
      revision_id: "kr_target_merged",
      version: 2,
      changed_fields: ["status", "merged_into_id"],
      index_state: "current",
      warnings: [],
    }],
    side_effects: {},
  });

  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([source, target])),
    knowledgeRead: vi.fn().mockImplementation(async (input: { items: Array<{ entry_id: string }> }) => {
      return readResult([input.items[0].entry_id === target.entry_id ? targetDoc : sourceDoc]);
    }),
    knowledgeWrite,
  });
  await flush();

  await click("合并到…");
  await click("合并到 目标规则");
  await flush();
  expect(text()).toContain("确认合并");

  await act(async () => {
    setValue(field("knowledge-action-reason"), "统一收口重复规则");
  });
  await click("确认执行");
  await flush();

  const command = knowledgeWrite.mock.calls[0]?.[0]?.commands?.[0];
  expect(command).toMatchObject({
    action: "merge",
    entry_id: source.entry_id,
    expected_revision_id: source.revision_id,
    into_entry_id: target.entry_id,
    into_expected_revision_id: target.revision_id,
    reason: "统一收口重复规则",
  });
  // Shared citation is deduplicated; unique source citation is preserved.
  expect(command.replacement.citations).toHaveLength(2);
  const blockTexts = command.replacement.document.blocks.map((block: { text: string }) => block.text);
  expect(blockTexts).toContain("目标已有正文");
  expect(blockTexts).toContain("并入来源：来源规则");
  expect(blockTexts).toContain("来源补充说明");
  expect(command.replacement.document.blocks.find((block: { text: string }) => block.text === "来源引用原文")?.citation_ids).toEqual(["ct_m_1"]);
  expect(text()).toContain("已合并到「目标规则」。");
});

test("KN-005: restoring an archived entry passes current_revision_id", async () => {
  const archived = summaryOf("kn_archived_entry", "已归档条目", { status: "archived" });
  const knowledgeWrite = vi.fn().mockResolvedValue({
    schema_version: 2,
    results: [{
      operation_id: "op_restore",
      request_id: "req_restore",
      outcome: "restored",
      entry_id: archived.entry_id,
      revision_id: "kr_restored",
      version: 2,
      changed_fields: ["status"],
      index_state: "current",
      warnings: [],
    }],
    side_effects: {},
  });

  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([archived])),
    knowledgeRead: vi.fn().mockResolvedValue(readResult([documentItem(archived, { state: stateOf({ status: "archived" }) })])),
    knowledgeWrite,
  });
  await flush();

  await click("恢复");
  await act(async () => {
    setValue(field("knowledge-action-reason"), "规则重新生效");
  });
  await click("确认执行");
  await flush();

  const command = knowledgeWrite.mock.calls[0]?.[0]?.commands?.[0];
  expect(command).toMatchObject({
    action: "restore",
    entry_id: archived.entry_id,
    expected_revision_id: archived.revision_id,
    restore_revision_id: archived.revision_id,
    reason: "规则重新生效",
  });
});

test("KN-006: pressing Enter in citation picker searches mail without submitting editor, and dirty close asks confirmation", async () => {
  const mailSearch = vi.fn().mockResolvedValue({
    count: 1, total: 1, page: 1, pageCount: 1, limit: 20,
    results: [{ id: 12, api_mid: "mid-12", subject: "发布审批通知", from_addr: "rel@example.test", date: "2026-09-05T08:00:00+08:00", snippet: "审批通过" }],
  });
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([])),
    knowledgeRead: vi.fn(),
    mailSearch,
  });

  await click("新建知识");
  await click("从邮件选取引用");
  const picker = field("knowledge-citation-picker");
  await act(async () => {
    setValue(picker, "发布审批");
  });
  await act(async () => {
    picker.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();

  expect(mailSearch).toHaveBeenCalledWith({ keyword: "发布审批", limit: 20 });
  expect(text()).toContain("发布审批通知");
  expect(text()).not.toContain("标题不能为空。");

  // Dirty close protection
  await act(async () => {
    setValue(field("knowledge-editor-entry-title"), "未保存标题");
  });
  await click("关闭");
  expect(text()).toContain("有未保存的编辑内容");
  await click("继续编辑");
  expect((field("knowledge-editor-entry-title") as HTMLInputElement).value).toBe("未保存标题");
  await click("取消");
  await click("放弃并关闭");
  expect(container?.querySelector("#knowledge-editor-entry-title")).toBeNull();
});

test("KN-007 & KN-008 & KN-009: reviewDueOnly empty state clears stale detail, FilterPopover badge excludes reviewDueOnly, error toast dismisses, and source drawer provides copy feedback", async () => {
  const entry = summaryOf("kn_not_due", "未到期条目", { review_due: false, source_count: 1 });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: vi.fn().mockImplementation(async (input: { items: Array<Record<string, unknown>> }) => {
      if (input.items[0].view === "source") {
        return readResult([{
          view: "source",
          source_version_id: "sv_1",
          source_kind: "email",
          verification: "captured",
          display_name: "原文邮件",
          text: "原文内容片段",
          truncated: false,
          next_cursor: null,
          warnings: [],
        }]);
      }
      return readResult([documentItem(entry, {
        citations: [{ id: "ct_1", excerpt: "原文内容片段", source_version_id: "sv_1" }],
      })]);
    }),
  });
  await flush();

  // Source drawer deduplicated inside SideDrawer + copy feedback
  await click("查看来源");
  await flush();
  expect(container?.querySelectorAll(".knowledge-source__header")).toHaveLength(0);
  await click("复制全文");
  expect(writeText).toHaveBeenCalledWith("原文内容片段");
  expect(text()).toContain("✓ 已复制");
  await click("关闭来源");

  // reviewDueOnly empty state clears stale detail and does not pollute FilterPopover count
  await click("仅看待复核");
  await flush();
  expect(text()).toContain("当前列表中没有待复核条目");
  expect(container?.querySelector(".workspace-detail")).toBeNull();
  const filterBtn = container?.querySelector(".zy-filter-popover__trigger, button[aria-haspopup]");
  expect(filterBtn?.textContent).not.toContain("1");

  // Error toast is dismissible
  await click("查看全部条目");
  await flush();
  await click("归档");
  await click("确认执行");
  await flush();
  expect(text()).toContain("请填写原因");
  await click("关闭错误提示");
  expect(container?.querySelector(".workspace-toast--error")).toBeNull();
});

test("hosts revision history inside SideDrawer and keeps it mutually exclusive with citation source drawer", async () => {
  const entry = summaryOf("kn_drawer_mutex", "抽屉互斥测试", { source_count: 1 });
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: vi.fn().mockImplementation(async (input: { items: Array<Record<string, unknown>> }) => {
      const view = input.items[0].view;
      if (view === "history") {
        return readResult([{
          view: "history",
          entry_id: entry.entry_id,
          next_cursor: null,
          revisions: [{
            revision_id: "kr_2",
            revision_no: 2,
            action: "revise",
            created_at: "2026-09-06T08:00:00+08:00",
            created_by: "user",
            title: "抽屉互斥测试",
          }],
        }]);
      }
      if (view === "source") {
        return readResult([{
          view: "source",
          source_version_id: "sv_mutex",
          source_kind: "email",
          verification: "captured",
          display_name: "引用原文",
          text: "证据片段",
          truncated: false,
          next_cursor: null,
          warnings: [],
        }]);
      }
      return readResult([documentItem(entry, {
        citations: [{ id: "ct_mutex", excerpt: "证据片段", source_version_id: "sv_mutex" }],
      })]);
    }),
  });
  await flush();

  // Open revision history -> mounted inside SideDrawer with embedded heading deduplication
  await click("修订历史");
  await flush();
  expect(container?.querySelectorAll("[data-testid='side-drawer-backdrop']")).toHaveLength(1);
  expect(container?.querySelector(".zy-side-drawer__title")?.textContent).toBe("修订历史");
  expect(container?.querySelector(".workspace-knowledge-history__header")).toBeNull();
  expect(container?.querySelector('[data-testid="knowledge-category-rail"]')).not.toBeNull();

  // Opening source drawer alongside history renders the dual side-by-side drawer
  await click("查看来源");
  await flush();
  expect(container?.querySelectorAll("[data-testid='side-drawer-backdrop']")).toHaveLength(1);
  expect(container?.querySelector(".zy-side-drawer__title")?.textContent).toBe("修订历史与引用来源");
  expect(container?.querySelector('[data-testid="knowledge-dual-drawer"]')).not.toBeNull();
  expect(container?.querySelector(".workspace-knowledge-history")).not.toBeNull();
  expect(container?.querySelector('[data-testid="knowledge-source-lines"] .knowledge-source__lineno')?.textContent).toBe("1");

  // Closing history keeps source drawer open standalone
  const closeHistoryBtn = container?.querySelector<HTMLButtonElement>('[data-testid="knowledge-dual-drawer"] button[aria-label="关闭历史"]');
  await act(async () => { closeHistoryBtn?.click(); });
  await flush();
  expect(container?.querySelector(".zy-side-drawer__title")?.textContent).toBe("引用来源");
  expect(container?.querySelector(".workspace-knowledge-history")).toBeNull();
});

test("allows restoring revision 1 when it is not the current revision", async () => {
  const entry = summaryOf("kn_restore_v1", "恢复初始版本测试", { revision_id: "rev_2" });
  await mount({
    knowledgeSearch: vi.fn().mockResolvedValue(searchResult([entry])),
    knowledgeRead: vi.fn().mockImplementation(async (body: { items: Array<Record<string, unknown>> }) => {
      const item = body.items[0];
      if (item.view === "history") {
        return readResult([{
          view: "history",
          entry_id: entry.entry_id,
          next_cursor: null,
          revisions: [
            { revision_id: "rev_2", revision_no: 2, action: "revise", created_at: "2026-09-02T00:00:00.000Z", created_by: "user", title: "v2" },
            { revision_id: "rev_1", revision_no: 1, action: "create", created_at: "2026-09-01T00:00:00.000Z", created_by: "user", title: "v1" },
          ],
        }]);
      }
      return readResult([documentItem(entry)]);
    }),
  });
  await flush();
  await click("修订历史");
  await flush();
  expect(container?.querySelector('[data-testid="knowledge-history-restore-notice"]')?.textContent).toBe("恢复历史版本将生成新版本，不直接覆写");
  const restoreV1 = container?.querySelector('button[aria-label="恢复第 1 版"]');
  expect(restoreV1?.textContent).toBe("恢复为新版本");
  expect(container?.querySelector('button[aria-label="恢复第 2 版"]')).toBeNull();
});
