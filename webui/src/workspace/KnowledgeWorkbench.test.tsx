import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { KnowledgeWorkbench } from "./KnowledgeWorkbench";
import type { KnowledgeSearchResult, KnowledgeSummary } from "./types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

function summaryOf(entryId: string, title: string): KnowledgeSummary {
  return {
    entry_id: entryId,
    revision_id: `kr_${entryId.slice(3)}`,
    version: 1,
    title,
    claim: title,
    kind: "fact",
    status: "active",
    sensitivity: "normal",
    updated_at: "2026-09-05T08:00:00+08:00",
    review_due: false,
    source_count: 0,
    matched_fields: [],
    warnings: [],
  };
}

function searchResult(items: KnowledgeSummary[] = []): KnowledgeSearchResult {
  return {
    schema_version: 2,
    items,
    next_cursor: null,
    search_complete: true,
    coverage: "complete",
    warnings: [],
  };
}

/**
 * The knowledge surface talks to one endpoint, by POST, with a body.
 *
 * These tests stub `fetch` rather than the api object, so the assertion about
 * *which* call is made is also an assertion about the URL and the method. The
 * old suite asserted `/api/workspace/knowledge?page_size=50` and would have
 * gone on passing against a component that no longer used the route at all,
 * had the response shape not changed first.
 */
function knowledgeFetch(items: KnowledgeSummary[] = []) {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => searchResult(items),
    text: async () => JSON.stringify(searchResult(items)),
  });
}

async function renderWorkbench(props: Parameters<typeof KnowledgeWorkbench>[0] = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<KnowledgeWorkbench {...props} />);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

test("renders one 结论 surface with no tab bar and the agent-memory header", async () => {
  const fetchMock = knowledgeFetch();
  vi.stubGlobal("fetch", fetchMock);

  await renderWorkbench({ initialSection: "audit" });

  expect(container?.querySelector("h1")?.textContent).toBe("知识");
  expect(container?.querySelector(".knowledge-workbench__badge")).toBeNull();
  expect(container?.querySelector(".knowledge-workbench__policy-summary")).toBeNull();
  expect(container?.querySelector(".knowledge-workbench__policy-trigger")?.textContent?.trim()).toBe("可信来源");
  expect(container?.querySelectorAll('[role="tab"]')).toHaveLength(0);
  expect(container?.querySelector('[role="tablist"]')).toBeNull();
  expect(container?.querySelector("form[role=search]")).toBeNull();
  expect(container?.querySelector('input[type="search"]')).toBeNull();

  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("/api/knowledge/search");
  expect(init?.method).toBe("POST");
  // An empty search box is a listing, not a relevance judgement over nothing.
  expect(JSON.parse(String(init?.body))).toMatchObject({ scope_id: "personal", purpose: "browse" });
});

test("always renders the conclusions library regardless of a legacy section prop", async () => {
  const fetchMock = knowledgeFetch();
  vi.stubGlobal("fetch", fetchMock);

  await renderWorkbench({ initialSection: "review" });

  const requested = fetchMock.mock.calls.map(([url]) => url);
  expect(requested).toContain("/api/knowledge/search");
  expect(requested.some((url) => String(url).includes("/api/workspace/review"))).toBe(false);
  expect(container?.textContent).toContain("还没有知识");
  expect(container?.textContent).not.toContain("待处理");
});

test("offers a manual create path, and explains where knowledge otherwise comes from", async () => {
  const fetchMock = knowledgeFetch();
  vi.stubGlobal("fetch", fetchMock);

  await renderWorkbench();

  expect(container?.textContent).toContain("还没有知识");
  expect(container?.textContent).toContain("Agent 会在每日日报中沉淀值得长期复用的结论，你也可以直接新建一条。");
  // T16 asks for a human create entry, and this is it. The V1 panel had none:
  // corrections went through an analysis editor that only an agent opened.
  const labels = Array.from(container?.querySelectorAll("button") || [], (button) => button.textContent?.trim());
  expect(labels).toContain("新建知识");
  expect(labels).not.toContain("新建分析");
});

test("opens the V2 editor for an existing conclusion", async () => {
  const entry = summaryOf("kn_budget_conclusion", "预算结论");
  const fetchMock = vi.fn().mockImplementation(async (url: string) => {
    if (url !== "/api/knowledge/read") {
      return { ok: true, status: 200, json: async () => searchResult([entry]), text: async () => "" };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        schema_version: 2,
        returned_chars: 40,
        items: [{
          view: "document",
          summary: entry,
          document: { schema_version: 1, blocks: [{ id: "bk_1", kind: "paragraph", text: "预算结论正文", citation_ids: [] }] },
          citations: [],
          truncated: false,
          next_cursor: null,
          content_hash: "sha256:aa",
          warnings: [],
          current_revision_id: "kr_budget_conclusion",
          state: {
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
          },
        }],
      }),
      text: async () => "",
    };
  });
  vi.stubGlobal("fetch", fetchMock);

  await renderWorkbench();

  expect(container?.textContent).toContain("预算结论");
  const labels = Array.from(container?.querySelectorAll("button") || [], (button) => button.textContent?.trim());
  expect(labels).toContain("修订");
  expect(labels).not.toContain("编辑分析");
});

test("places the trust policy trigger in the header and opening settings only reads policy/status without writing knowledge", async () => {
  const fetchMock = vi.fn().mockImplementation(async (url: string) => {
    if (url === "/api/workspace/knowledge-policy") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: 4,
          account_namespace: "test",
          channels: [
            {
              channel_id: "channel-1",
              source_match: { sender: "rules@example.com", subject_prefix: "[制度]" },
              knowledge_types: ["formal_rule", "decision"],
              scope: "personal",
              enabled: true,
            },
          ],
        }),
        text: async () => "",
      };
    }
    if (url === "/api/workspace/hindsight-status") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          state: "sync_deferred",
          configured: false,
          allow_write: false,
        }),
        text: async () => "",
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => searchResult([]),
      text: async () => JSON.stringify(searchResult([])),
    };
  });
  vi.stubGlobal("fetch", fetchMock);

  await renderWorkbench();

  const toggleBtn = container?.querySelector<HTMLButtonElement>(".knowledge-workbench__policy-trigger");
  expect(toggleBtn?.textContent?.trim()).toBe("可信来源");
  expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
  expect(container?.querySelector("#knowledge-policy-region")).toBeNull();

  await act(async () => {
    toggleBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(toggleBtn?.getAttribute("aria-expanded")).toBe("true");
  expect(container?.querySelector("#knowledge-policy-region")).not.toBeNull();
  expect(toggleBtn?.textContent?.trim()).toBe("可信来源 (1)");
  expect(toggleBtn?.getAttribute("title")).toContain("已启用 1 条可信来源");

  const calledUrls = fetchMock.mock.calls.map(([url, init]) => `${(init as RequestInit | undefined)?.method || "GET"} ${url}`);
  expect(calledUrls).toContain("GET /api/workspace/knowledge-policy");
  expect(calledUrls).toContain("GET /api/workspace/hindsight-status");
  expect(calledUrls.some((item) => item.includes("/api/knowledge/write"))).toBe(false);
  expect(calledUrls.some((item) => item.startsWith("PUT "))).toBe(false);

  // Collapsing keeps the concise count on the trigger button while reclaiming reading space
  await act(async () => {
    toggleBtn?.click();
  });
  expect(container?.querySelector("#knowledge-policy-region")).toBeNull();
  expect(toggleBtn?.textContent?.trim()).toBe("可信来源 (1)");
  expect(toggleBtn?.getAttribute("title")).toContain("已启用 1 条可信来源");

  // Re-opening and adding an unsaved channel preserves the draft across collapse/re-open
  await act(async () => {
    toggleBtn?.click();
    await Promise.resolve();
  });
  const addBtn = Array.from(container?.querySelectorAll("button") || []).find((button) =>
    button.textContent?.includes("添加可信来源"),
  );
  await act(async () => {
    addBtn?.click();
  });
  expect(container?.querySelectorAll("fieldset")).toHaveLength(2);

  await act(async () => {
    toggleBtn?.click();
  });
  expect(toggleBtn?.textContent?.trim()).toBe("可信来源 · 未保存");
  expect(toggleBtn?.getAttribute("data-dirty")).toBe("true");
  expect(toggleBtn?.getAttribute("title")).toContain("可信来源有未保存更改");

  await act(async () => {
    toggleBtn?.click();
    await Promise.resolve();
  });
  expect(container?.querySelectorAll("fieldset")).toHaveLength(2);
});

