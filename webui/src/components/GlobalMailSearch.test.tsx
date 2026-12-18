import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GlobalMailSearch } from "./GlobalMailSearch";
import { DEFAULT_MAIL_SEARCH_FILTERS } from "../search-state";

const record = (query: string) => ({
  id: query,
  query,
  keywordMode: "phrase" as const,
  filters: { ...DEFAULT_MAIL_SEARCH_FILTERS },
  sort: "relevance" as const,
});

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function renderSearch(props: Partial<React.ComponentProps<typeof GlobalMailSearch>> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const defaults = {
    value: "",
    recentQueries: [record("旧项目"), record("预算")],
    onChange: vi.fn(),
    onSubmit: vi.fn(),
  };
  return act(async () => {
    root?.render(<GlobalMailSearch {...defaults} {...props} />);
    await Promise.resolve();
  });
}

describe("GlobalMailSearch", () => {
  it("renders a labeled search combobox and exposes recent searches on focus", async () => {
    await renderSearch();
    const search = container?.querySelector('[role="search"]');
    const input = container?.querySelector<HTMLInputElement>('input[type="search"]');

    expect(search).not.toBeNull();
    expect(input?.getAttribute("aria-label")).toBe("全局邮件搜索");
    expect(input?.getAttribute("name")).toBe("query");
    expect(input?.getAttribute("autocomplete")).toBe("off");
    expect(input?.getAttribute("aria-haspopup")).toBe("listbox");
    expect(input?.getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      input?.focus();
      await Promise.resolve();
    });

    expect(container?.querySelector('[role="listbox"]')?.textContent).toContain("旧项目");
    expect(input?.getAttribute("aria-expanded")).toBe("true");
    expect(input?.getAttribute("aria-controls")).toBeTruthy();
  });

  it("supports keyboard selection, submit, and escape without losing the query", async () => {
    const onSubmit = vi.fn();
    await renderSearch({ value: "预算", recentQueries: [record("预算复盘")], onSubmit });
    const input = container?.querySelector<HTMLInputElement>('input[type="search"]');
    expect(input).not.toBeNull();

    await act(async () => {
      input?.focus();
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await Promise.resolve();
    });

    expect(input?.getAttribute("aria-activedescendant")).toBeTruthy();
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });
    expect(onSubmit).toHaveBeenCalledWith("预算复盘", "all", expect.objectContaining({ query: "预算复盘" }));

    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    expect(input?.value).toBe("预算");
    expect(input?.getAttribute("aria-expanded")).toBe("false");
  });

  it("submits the current value from the form", async () => {
    const onSubmit = vi.fn();
    await renderSearch({ value: "  项目  ", onSubmit });
    const form = container?.querySelector("form");

    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onSubmit).toHaveBeenCalledWith("项目", "all");
  });

  it("exposes one visible scope control and submits it with the query", async () => {
    const onSubmit = vi.fn();
    const onScopeChange = vi.fn();
    await renderSearch({ value: "预算", scope: "all", onSubmit, onScopeChange });
    const scope = container?.querySelector<HTMLSelectElement>('select[aria-label="邮件范围"]');
    expect(scope).not.toBeNull();
    expect(container?.querySelectorAll('select[aria-label="邮件范围"]')).toHaveLength(1);

    await act(async () => {
      if (!scope) return;
      scope.value = "outbound";
      scope.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(onScopeChange).toHaveBeenCalledWith("outbound");

    await act(async () => {
      container?.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(onSubmit).toHaveBeenCalledWith("预算", "all");
  });

  it("explains the structured recipient filter for outbound scope", async () => {
    await renderSearch({ scope: "outbound", scopeHint: "按收件人查找可使用筛选中的“收件人”条件。" });
    const input = container?.querySelector<HTMLInputElement>('input[type="search"]');
    await act(async () => {
      input?.focus();
      await Promise.resolve();
    });
    expect(container?.textContent).toContain("按收件人查找可使用筛选中的“收件人”条件");
  });

  it("exposes explicit phrase and all-words modes as a draft-only change", async () => {
    const onKeywordModeChange = vi.fn();
    await renderSearch({
      value: "预算 审核",
      committedValue: "预算 审核",
      keywordMode: "all_words",
      committedKeywordMode: "phrase",
      onKeywordModeChange,
    });
    const mode = container?.querySelector<HTMLSelectElement>('select[aria-label="关键词匹配模式"]');
    expect(mode?.value).toBe("all_words");
    expect(container?.textContent).toContain("按 Enter 搜索");
    await act(async () => {
      if (!mode) return;
      mode.value = "phrase";
      mode.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(onKeywordModeChange).toHaveBeenCalledWith("phrase");
  });

  it("shows an explicit submit action and cancel edit only while the draft is dirty", async () => {
    const onCancelEdit = vi.fn();
    await renderSearch({ value: "合同", committedValue: "预算", onCancelEdit });
    expect(container?.textContent).toContain("按 Enter 搜索");
    await act(async () => {
      Array.from(container?.querySelectorAll("button") || [])
        .find((button) => button.textContent?.trim() === "取消编辑")
        ?.click();
      await Promise.resolve();
    });
    expect(onCancelEdit).toHaveBeenCalled();
  });

  it("does not submit while an IME composition is active", async () => {
    const onSubmit = vi.fn();
    await renderSearch({ value: "合同", onSubmit });
    const input = container?.querySelector<HTMLInputElement>('input[type="search"]');
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
      await Promise.resolve();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("closes recent searches when the pointer leaves the search shell", async () => {
    await renderSearch();
    const input = container?.querySelector<HTMLInputElement>('input[type="search"]');
    const outside = document.createElement("button");
    outside.type = "button";
    document.body.append(outside);

    try {
      await act(async () => {
        input?.focus();
        await Promise.resolve();
      });
      expect(input?.getAttribute("aria-expanded")).toBe("true");

      await act(async () => {
        outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        await Promise.resolve();
      });

      expect(container?.querySelector('[role="listbox"]')).toBeNull();
      expect(input?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      outside.remove();
    }
  });

  it("closes recent searches when keyboard focus moves outside the shell", async () => {
    await renderSearch();
    const input = container?.querySelector<HTMLInputElement>('input[type="search"]');
    const outside = document.createElement("button");
    outside.type = "button";
    document.body.append(outside);

    try {
      await act(async () => {
        input?.focus();
        await Promise.resolve();
      });
      expect(input?.getAttribute("aria-expanded")).toBe("true");

      await act(async () => {
        outside.focus();
        await Promise.resolve();
      });

      expect(container?.querySelector('[role="listbox"]')).toBeNull();
      expect(input?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      outside.remove();
    }
  });
});
