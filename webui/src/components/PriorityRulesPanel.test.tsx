import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PriorityRulesPanel } from "./PriorityRulesPanel";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

const legacyRule = {
  id: "legacy-sender",
  enabled: true,
  type: "sender",
  pattern: "Finance Team <finance@example.com>",
  match: "contains",
  level: "P1",
  source: "legacy",
} as const;

const keywordRule = {
  id: "keyword-1",
  enabled: true,
  type: "keyword",
  pattern: "quarterly report",
  match: "contains",
  level: "P2",
  source: "user",
} as const;

const serverSnapshot = {
  schema_version: 1,
  revision: 7,
  updated_at: "2026-08-31T09:00:00+08:00",
  rules: [legacyRule, keywordRule],
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const renderPanel = async (onHistoryApplied?: () => void) => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<PriorityRulesPanel onHistoryApplied={onHistoryApplied} />);
    await flush();
  });
};

const ruleRows = () => Array.from(container?.querySelectorAll<HTMLElement>("[data-rule-row]") || []);
const buttonNamed = (name: string) => Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || [])
  .find((button) => button.textContent?.trim() === name);

async function clickButton(name: string) {
  const button = buttonNamed(name);
  expect(button).toBeDefined();
  await act(() => button?.click());
}

async function changeField(selector: string, value: string) {
  const field = container?.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
  expect(field).toBeDefined();
  await act(() => {
    if (!field) return;
    if (field instanceof HTMLSelectElement) {
      field.value = value;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

test("loads an ordered snapshot and explains how to apply saved rules to history", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));

  await renderPanel();

  expect(container?.textContent).toContain("优先级规则");
  expect(container?.textContent).toContain("历史入站邮件可先预览，再应用已保存的规则");
  expect(container?.textContent).toContain("修订 v7");
  expect(ruleRows()).toHaveLength(2);
});

test("renders a compact rule summary, ordered positions, and level badges", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));

  await renderPanel();

  expect(container?.querySelector("[data-rules-summary]")?.textContent).toContain("2 条规则");
  expect(container?.querySelector("[data-rules-summary]")?.textContent).toContain("2 条启用");
  expect(container?.querySelector('[data-rule-row="legacy-sender"] [data-rule-position]')?.textContent).toBe("01");
  expect(container?.querySelector('[data-rule-row="legacy-sender"] [data-priority-level="P1"]')?.textContent).toBe("关注（至少重要）");
  expect(container?.textContent ?? "").not.toMatch(/\bP[012]\b/);
  expect(container?.querySelector('[data-rule-row="keyword-1"] [data-rule-position]')?.textContent).toBe("02");
  expect(container?.querySelector("[data-rules-feedback][aria-live='polite']")).not.toBeNull();
});

test("keeps a degraded snapshot visibly read-only", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ...serverSnapshot, degraded: true }) })));

  await renderPanel();

  const senderButton = Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || []).find((button) => button.textContent?.includes("新增发件人规则"));
  expect(senderButton?.disabled).toBe(true);
  const toggle = container?.querySelector('[data-rule-row="legacy-sender"] [data-rule-field="enabled"]');
  expect(toggle?.getAttribute("role")).toBe("switch");
  expect(toggle).toHaveProperty("disabled", true);
});

test("connects primary actions and pattern guidance for keyboard and assistive technology users", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));

  await renderPanel();

  const saveButton = Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || []).find((button) => button.textContent?.includes("保存更改"));
  const pattern = container?.querySelector<HTMLInputElement>('[data-rule-row="legacy-sender"] [data-rule-field="pattern"]');

  expect(saveButton?.classList.contains("priority-rules-save-button")).toBe(true);
  expect(pattern?.getAttribute("aria-describedby")).toBe("priority-rule-pattern-help-legacy-sender");
  expect(container?.querySelector("#priority-rule-pattern-help-legacy-sender")?.textContent).toContain("完整邮箱地址");
});

test("renders migrated legacy rules with their contains semantics and badge", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));

  await renderPanel();

  const legacyRow = container?.querySelector<HTMLElement>('[data-rule-row="legacy-sender"]');
  expect(legacyRow?.textContent).toContain("旧版规则");
  expect((legacyRow?.querySelector('[data-rule-field="match"]') as HTMLSelectElement)?.value).toBe("contains");
});

test("shows a warning when the server recovered rules from its backup", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ...serverSnapshot, recovered_from_backup: true }) })));

  await renderPanel();

  expect(container?.textContent).toContain("已从备份恢复");
});

test("creates a sender draft with explicit exact-match guidance", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));

  await renderPanel();

  const senderButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("新增发件人规则"));
  await act(async () => {
    senderButton?.click();
    await flush();
  });

  const createPanel = container?.querySelector<HTMLElement>("[data-new-rule]");
  expect(createPanel?.textContent).toContain("邮箱地址精准匹配");
  expect(createPanel?.textContent).toContain("不匹配显示名称、域名或地址片段");
  expect(createPanel?.querySelector<HTMLButtonElement>('[data-new-rule-action="submit"]')?.disabled).toBe(true);

  const pattern = createPanel?.querySelector<HTMLInputElement>('[data-new-rule-field="pattern"]');
  await act(async () => {
    if (pattern) {
      pattern.value = "  alerts@example.com  ";
      pattern.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await flush();
  });
  await act(async () => {
    createPanel?.querySelector<HTMLButtonElement>('[data-new-rule-action="submit"]')?.click();
    await flush();
  });

  const addedRow = ruleRows().find((row) => row.dataset.ruleRow !== "legacy-sender" && row.dataset.ruleRow !== "keyword-1");
  expect(addedRow).toBeDefined();
  expect((addedRow?.querySelector('[data-rule-field="pattern"]') as HTMLInputElement)?.value).toBe("alerts@example.com");
  expect((addedRow?.querySelector('[data-rule-field="match"]') as HTMLSelectElement)?.value).toBe("exact");
  expect(addedRow?.querySelector('[data-rule-field="match"] option[value="contains"]')).toBeNull();
  expect((addedRow?.querySelector('[data-rule-field="enabled"]') as HTMLInputElement)?.checked).toBe(true);
  expect(container?.textContent).toContain("已加入草稿");
  expect(container?.querySelector("[data-rule-field=regex]")).toBeNull();
});

test("explains keyword contains matching before creating a keyword rule", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));

  await renderPanel();
  const keywordButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("新增关键词规则"));
  await act(async () => {
    keywordButton?.click();
    await flush();
  });

  const createPanel = container?.querySelector<HTMLElement>("[data-new-rule]");
  expect(createPanel?.textContent).toContain("主题和正文包含匹配");
  expect(createPanel?.textContent).toContain("不区分大小写");
  expect(createPanel?.textContent).toContain("不支持正则或通配符");
  expect(createPanel?.querySelector('[data-new-rule-field="pattern"]')?.getAttribute("aria-describedby")).toBe("priority-new-rule-pattern-help");
});

test("closes the new-rule composer with Escape without creating a draft", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));

  await renderPanel();
  const senderButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("新增发件人规则"));
  await act(async () => {
    senderButton?.click();
    await flush();
  });

  const pattern = container?.querySelector<HTMLInputElement>('[data-new-rule-field="pattern"]');
  await act(async () => {
    pattern?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
  });

  expect(container?.querySelector("[data-new-rule]")).toBeNull();
  expect(ruleRows()).toHaveLength(2);
});

test("submits a valid new rule with Enter from the pattern field", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));

  await renderPanel();
  const keywordButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("新增关键词规则"));
  await act(async () => {
    keywordButton?.click();
    await flush();
  });

  const pattern = container?.querySelector<HTMLInputElement>('[data-new-rule-field="pattern"]');
  await act(async () => {
    if (pattern) {
      pattern.value = "敏感信息";
      pattern.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await flush();
    pattern?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });

  const addedRow = ruleRows().find((row) => row.dataset.ruleRow !== "legacy-sender" && row.dataset.ruleRow !== "keyword-1");
  expect((addedRow?.querySelector('[data-rule-field="pattern"]') as HTMLInputElement)?.value).toBe("敏感信息");
  expect(container?.querySelector("[data-new-rule]")).toBeNull();
});

test("edits draft state immutably and supports toggle, delete, keyboard reorder, and drag reorder", async () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => serverSnapshot }));
  vi.stubGlobal("fetch", fetchMock);

  await renderPanel();
  const originalOrder = serverSnapshot.rules.map((rule) => rule.id);
  const legacyToggle = container?.querySelector<HTMLInputElement>('[data-rule-row="legacy-sender"] [data-rule-field="enabled"]');
  await act(async () => {
    legacyToggle?.click();
    await flush();
  });
  expect(legacyToggle?.checked).toBe(false);
  expect(serverSnapshot.rules[0].enabled).toBe(true);

  const moveUp = container?.querySelector<HTMLButtonElement>('[data-rule-row="keyword-1"] [aria-label="规则上移"]');
  await act(async () => {
    moveUp?.click();
    await flush();
  });
  expect(ruleRows().map((row) => row.dataset.ruleRow)).toEqual(["keyword-1", "legacy-sender"]);
  expect(serverSnapshot.rules.map((rule) => rule.id)).toEqual(originalOrder);

  const firstRow = container?.querySelector<HTMLElement>('[data-rule-row="keyword-1"]');
  const secondRow = container?.querySelector<HTMLElement>('[data-rule-row="legacy-sender"]');
  await act(async () => {
    firstRow?.dispatchEvent(new Event("dragstart", { bubbles: true }));
    secondRow?.dispatchEvent(new Event("drop", { bubbles: true }));
    await flush();
  });
  expect(ruleRows().map((row) => row.dataset.ruleRow)).toEqual(["legacy-sender", "keyword-1"]);

  const deleteButton = container?.querySelector<HTMLButtonElement>('[data-rule-row="keyword-1"] [aria-label="删除规则"]');
  await act(async () => {
    deleteButton?.click();
    await flush();
  });
  expect(container?.querySelector('[data-rule-row="keyword-1"]')?.classList.contains("priority-rules-row--pending-delete")).toBe(true);
  await act(async () => {
    container?.querySelector<HTMLButtonElement>('[data-rule-row="keyword-1"] [data-rule-action="confirm-delete"]')?.click();
    await flush();
  });
  expect(container?.querySelector('[data-rule-row="keyword-1"]')).toBeNull();
  expect(serverSnapshot.rules).toHaveLength(2);
});

test("keeps a deletion reversible until the user confirms it", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));

  await renderPanel();
  const confirmMock = vi.fn(() => false);
  vi.stubGlobal("confirm", confirmMock);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>('[data-rule-row="keyword-1"] [aria-label="删除规则"]')?.click();
    await flush();
  });

  expect(confirmMock).not.toHaveBeenCalled();
  expect(container?.querySelector('[data-rule-row="keyword-1"]')?.textContent).toContain("确认移除这条规则");
  expect(container?.querySelector('[data-rule-row="keyword-1"]')?.textContent).toContain("保存后才会生效");
  await act(async () => {
    container?.querySelector<HTMLButtonElement>('[data-rule-row="keyword-1"] [data-rule-action="cancel-delete"]')?.click();
    await flush();
  });
  expect(container?.querySelector('[data-rule-row="keyword-1"]')).not.toBeNull();
});

test("blocks saving while a deletion is waiting for confirmation", async () => {
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    if (String(input) === "/api/priority-rules" && init?.method === "PUT") {
      return { ok: true, json: async () => serverSnapshot };
    }
    return { ok: true, json: async () => serverSnapshot };
  });
  vi.stubGlobal("fetch", fetchMock);

  await renderPanel();
  const pattern = container?.querySelector<HTMLInputElement>('[data-rule-row="legacy-sender"] [data-rule-field="pattern"]');
  await act(async () => {
    if (pattern) {
      pattern.value = "draft@example.com";
      pattern.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await flush();
    container?.querySelector<HTMLButtonElement>('[data-rule-row="keyword-1"] [aria-label="删除规则"]')?.click();
    await flush();
  });

  const saveButton = Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || []).find((button) => button.textContent?.includes("保存更改"));
  expect(saveButton?.disabled).toBe(true);
  await act(async () => {
    saveButton?.click();
    await flush();
  });
  expect(fetchMock.mock.calls.some(([input, init]) => String(input) === "/api/priority-rules" && init?.method === "PUT")).toBe(false);
});

test("saves the original revision and complete draft, then accepts the returned snapshot", async () => {
  const savedSnapshot = { ...serverSnapshot, revision: 8, rules: [{ ...legacyRule, enabled: false }, keywordRule] };
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    if (String(input) === "/api/priority-rules" && init?.method === "PUT") {
      return { ok: true, json: async () => savedSnapshot };
    }
    return { ok: true, json: async () => serverSnapshot };
  });
  vi.stubGlobal("fetch", fetchMock);

  await renderPanel();
  await act(async () => {
    (container?.querySelector('[data-rule-row="legacy-sender"] [data-rule-field="enabled"]') as HTMLInputElement)?.click();
    await flush();
  });
  await act(async () => {
    Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("保存更改"))?.click();
    await flush();
  });

  const putCall = fetchMock.mock.calls.find(([input, init]) => String(input) === "/api/priority-rules" && init?.method === "PUT");
  expect(putCall).toBeDefined();
  expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({
    revision: 7,
    rules: [{ ...legacyRule, enabled: false, mode: "watch" }, { ...keywordRule, mode: "fixed" }],
  });
  expect(container?.textContent).toContain("修订 v8");
});

test("cancel restores the last server snapshot without saving", async () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => serverSnapshot }));
  vi.stubGlobal("fetch", fetchMock);

  await renderPanel();
  const pattern = container?.querySelector<HTMLInputElement>('[data-rule-row="legacy-sender"] [data-rule-field="pattern"]');
  await act(async () => {
    if (pattern) {
      pattern.value = "draft-only@example.com";
      pattern.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await flush();
  });
  expect(pattern?.value).toBe("draft-only@example.com");

  await act(async () => {
    Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "取消")?.click();
    await flush();
  });
  expect((container?.querySelector('[data-rule-row="legacy-sender"] [data-rule-field="pattern"]') as HTMLInputElement)?.value).toBe(legacyRule.pattern);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("keeps the draft after a 409 and offers an explicit reload", async () => {
  const latestSnapshot = { ...serverSnapshot, revision: 8, rules: [{ ...legacyRule, pattern: "new@example.com" }, keywordRule] };
  let putAttempt = false;
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    if (String(input) === "/api/priority-rules" && init?.method === "PUT") {
      putAttempt = true;
      return { ok: false, status: 409, json: async () => ({ code: "PRIORITY_RULES_CONFLICT", message: "冲突" }) };
    }
    return { ok: true, json: async () => (putAttempt ? latestSnapshot : serverSnapshot) };
  });
  vi.stubGlobal("fetch", fetchMock);

  await renderPanel();
  const pattern = container?.querySelector<HTMLInputElement>('[data-rule-row="legacy-sender"] [data-rule-field="pattern"]');
  await act(async () => {
    if (pattern) {
      pattern.value = "draft-kept@example.com";
      pattern.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await flush();
    Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("保存更改"))?.click();
    await flush();
  });

  expect(container?.textContent).toContain("服务端已有更新版本");
  expect((container?.querySelector('[data-rule-row="legacy-sender"] [data-rule-field="pattern"]') as HTMLInputElement)?.value).toBe("draft-kept@example.com");

  await act(async () => {
    Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("重新加载最新规则"))?.click();
    await flush();
  });
  expect((container?.querySelector('[data-rule-row="legacy-sender"] [data-rule-field="pattern"]') as HTMLInputElement)?.value).toBe("new@example.com");
});

test("shows a sanitized read-only state when GET reports an invalid store", async () => {
  const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => ({
    ok: false,
    status: 500,
    json: async () => ({ code: "PRIORITY_RULES_INVALID", message: "/Users/private/.zymail/data/priority-rules.json" }),
  }));
  vi.stubGlobal("fetch", fetchMock);

  await renderPanel();

  expect(container?.textContent).toContain("优先级规则暂时无法读取");
  expect(container?.textContent).not.toContain("/Users/private");
  const saveButton = Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || []).find((button) => button.textContent?.includes("保存更改"));
  expect(saveButton?.disabled).toBe(true);
  expect(fetchMock.mock.calls.some(([input, init]) => String(input) === "/api/priority-rules" && init?.method === "PUT")).toBe(false);
});

test("distinguishes fixed P1 from legacy watch when editing and creating rules", async () => {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ({
    ok: true,
    json: async () => init?.method === "PUT" ? {
      ...serverSnapshot, revision: 8, rules: JSON.parse(String(init.body)).rules,
    } : serverSnapshot,
  }));
  vi.stubGlobal("fetch", fetchMock);
  await renderPanel();

  const legacyEffect = '[data-rule-row="legacy-sender"] [aria-label="规则动作"]';
  expect(container?.querySelector(legacyEffect)).toHaveProperty("value", "watch");
  await changeField(legacyEffect, "P1");
  await clickButton("＋新增关键词规则");
  await changeField('[data-new-rule-field="pattern"]', "人工跟进");
  await changeField('[aria-label="新规则动作"]', "watch");
  await clickButton("添加规则");
  await clickButton("保存更改");

  const [, put] = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT") ?? [];
  expect(JSON.parse(String(put?.body)).rules).toEqual([
    { ...legacyRule, mode: "fixed" },
    { ...keywordRule, mode: "fixed" },
    expect.objectContaining({ type: "keyword", pattern: "人工跟进", level: "P1", mode: "watch" }),
  ]);
  expect(container?.textContent).toContain("跳过该条「紧急」规则");
  expect(container?.textContent ?? "").not.toMatch(/\bP[012]\b/);
});

const historyPreview = {
  revision: 7,
  preview_token: "test-preview-token",
  scanned: 5,
  changed: 2,
  reason_only: 1,
  preserved_manual: 2,
  unchanged: 1,
  samples: [
    { email_id: 23, from_level: "P2", to_level: "P1" },
    { email_id: 24, from_level: "P2", to_level: "P2" },
  ],
};

test("previews a precise sender and explicitly applies the matching snapshot before refreshing", async () => {
  const onHistoryApplied = vi.fn();
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => ({
    ok: true,
    json: async () => ({
      "/api/priority-rules/history/preview": historyPreview,
      "/api/priority-rules/history/apply": { revision: 7, applied: 2, preserved_manual: 2 },
    })[url] ?? serverSnapshot,
  }));
  vi.stubGlobal("fetch", fetchMock);
  await renderPanel(onHistoryApplied);

  expect(buttonNamed("预览历史重算")).toHaveProperty("disabled", true);
  await changeField('[aria-label="历史邮件发件人"]', "finance@example.com");
  await clickButton("预览历史重算");
  expect(container?.textContent).toContain("保留手动判级 2 封");
  expect(container?.textContent).toContain("其中 1 封仅更新判级依据");
  expect(container?.textContent).toContain("常规 → 重要");
  expect(container?.textContent).toContain("常规，更新依据");
  expect(container?.textContent ?? "").not.toMatch(/\bP[012]\b/);
  const sampleLink = container?.querySelector<HTMLAnchorElement>('a[aria-label="邮件 #23（在新标签页打开详情）"]');
  expect(sampleLink?.getAttribute("href")).toBe("?view=mail&mail_id=23&history_sample=1");
  expect(sampleLink?.target).toBe("_blank");
  const backupHint = buttonNamed("应用到历史邮件")?.getAttribute("aria-describedby");
  expect(backupHint).toBeTruthy();
  expect(document.getElementById(backupHint ?? "")?.textContent).toBe("应用前会自动备份本地数据库。");
  expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/apply"))).toBe(false);
  expect(onHistoryApplied).not.toHaveBeenCalled();

  await clickButton("应用到历史邮件");
  expect(fetchMock.mock.calls.slice(1).map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])).toEqual([
    ["/api/priority-rules/history/preview", "POST", { revision: 7, sender: "finance@example.com" }],
    ["/api/priority-rules/history/apply", "POST", { revision: 7, sender: "finance@example.com", preview_token: "test-preview-token" }],
  ]);
  expect(container?.textContent).toContain("已重算 2 封历史邮件");
  expect(buttonNamed("应用到历史邮件")).toBeUndefined();
  expect(onHistoryApplied).toHaveBeenCalledTimes(1);
});

test("accepts internal sender addresses and blocks control characters before previewing", async () => {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => ({
    ok: true,
    json: async () => url.endsWith("/preview") ? historyPreview : serverSnapshot,
  }));
  vi.stubGlobal("fetch", fetchMock);
  await renderPanel();

  const sender = '[aria-label="历史邮件发件人"]';
  await changeField(sender, "finance\u0081@example.com");
  expect(buttonNamed("预览历史重算")).toHaveProperty("disabled", true);
  await changeField(sender, "finance@intranet");
  expect(buttonNamed("预览历史重算")).toHaveProperty("disabled", false);
  await clickButton("预览历史重算");
  expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ revision: 7, sender: "finance@intranet" });
});

test.each(["network", "maintenance", "missing receipt"])("recovers an apply receipt using the same token after %s", async (failure) => {
  const onHistoryApplied = vi.fn();
  const receipt = { revision: 7, applied: 2, preserved_manual: 2 };
  const applyCalls: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/apply")) {
      applyCalls.push(JSON.parse(String(init?.body)));
      if (applyCalls.length === 1) {
        if (failure === "network") throw new Error("Response lost");
        if (failure === "maintenance") return { ok: false, status: 503 };
        return { ok: true, json: async () => ({}) };
      }
      return { ok: true, json: async () => receipt };
    }
    return { ok: true, json: async () => url.endsWith("/preview") ? historyPreview : serverSnapshot };
  }));
  await renderPanel(onHistoryApplied);

  await changeField('[aria-label="历史邮件发件人"]', "finance@example.com");
  await clickButton("预览历史重算");
  await clickButton("应用到历史邮件");
  expect(container?.querySelector('[role="alert"]')?.textContent).toContain("重试");
  expect(container?.textContent).toContain("预计更新 2 封");
  expect(onHistoryApplied).not.toHaveBeenCalled();

  await clickButton("重试本次应用");
  expect(applyCalls).toHaveLength(2);
  expect(applyCalls[1]).toEqual(applyCalls[0]);
  expect(container?.textContent).toContain("已重算 2 封历史邮件，保留手动判级 2 封");
  expect(onHistoryApplied).toHaveBeenCalledTimes(1);
});

test("clears a pending apply retry when the sender or saved rules change", async () => {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/apply")) return { ok: false, status: 503 };
    if (url.endsWith("/preview")) return { ok: true, json: async () => historyPreview };
    const snapshot = init?.method === "PUT" ? { ...serverSnapshot, revision: 8 } : serverSnapshot;
    return { ok: true, json: async () => snapshot };
  });
  vi.stubGlobal("fetch", fetchMock);
  await renderPanel();
  const sender = '[aria-label="历史邮件发件人"]';
  await changeField(sender, "finance@example.com");
  await clickButton("预览历史重算");
  await clickButton("应用到历史邮件");
  expect(buttonNamed("重试本次应用")).toHaveProperty("disabled", false);

  await changeField(sender, "audit@example.com");
  expect(buttonNamed("重试本次应用")).toBeUndefined();
  await clickButton("预览历史重算");
  await clickButton("应用到历史邮件");
  expect(buttonNamed("重试本次应用")).toHaveProperty("disabled", false);

  await changeField('[data-rule-row="keyword-1"] [data-rule-field="pattern"]', "调整规则");
  expect(buttonNamed("重试本次应用")).toBeUndefined();
  await clickButton("保存更改");
  expect(buttonNamed("重试本次应用")).toBeUndefined();
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/apply"))).toHaveLength(2);
});

test("invalidates previews after drafts, scope changes, or a conflicting apply", async () => {
  const onHistoryApplied = vi.fn();
  let applyStatus = 503;
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => ({
    ok: !url.endsWith("/apply"),
    status: url.endsWith("/apply") ? applyStatus : 200,
    json: async () => url.endsWith("/preview") ? historyPreview : serverSnapshot,
  }));
  vi.stubGlobal("fetch", fetchMock);
  await renderPanel(onHistoryApplied);

  await changeField('[aria-label="历史重算范围"]', "all");
  await clickButton("预览历史重算");
  expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ revision: 7 });
  expect(buttonNamed("应用到历史邮件")).toHaveProperty("disabled", false);

  await changeField('[data-rule-row="keyword-1"] [data-rule-field="pattern"]', "未保存草稿");
  expect(buttonNamed("应用到历史邮件")).toBeUndefined();
  expect(buttonNamed("预览历史重算")).toHaveProperty("disabled", true);
  await clickButton("取消");
  expect(buttonNamed("应用到历史邮件")).toBeUndefined();
  await clickButton("预览历史重算");
  await changeField('[aria-label="历史重算范围"]', "sender");
  expect(buttonNamed("应用到历史邮件")).toBeUndefined();

  await changeField('[aria-label="历史重算范围"]', "all");
  await clickButton("预览历史重算");
  await clickButton("应用到历史邮件");
  applyStatus = 409;
  await clickButton("重试本次应用");
  expect(container?.querySelector('[role="alert"]')?.textContent).toContain("请重新预览");
  expect(buttonNamed("应用到历史邮件")).toBeUndefined();
  expect(buttonNamed("重试本次应用")).toBeUndefined();
  expect(buttonNamed("预览历史重算")).toHaveProperty("disabled", false);
  expect(onHistoryApplied).not.toHaveBeenCalled();
});

test("ignores a delayed preview for a scope that changed", async () => {
  type PreviewResponse = { ok: boolean; json: () => Promise<unknown> };
  let resolvePreview!: (response: PreviewResponse) => void;
  const pendingPreview = new Promise<PreviewResponse>((resolve) => {
    resolvePreview = resolve;
  });
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (!url.endsWith("/preview")) return Promise.resolve({ ok: true, json: async () => serverSnapshot });
    if (JSON.parse(String(init?.body)).sender) return pendingPreview;
    return Promise.resolve({
      ok: true,
      json: async () => ({ ...historyPreview, scanned: 6, changed: 0, reason_only: 0, unchanged: 4, samples: [] }),
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  await renderPanel();

  await changeField('[aria-label="历史邮件发件人"]', "finance@example.com");
  await clickButton("预览历史重算");
  await changeField('[aria-label="历史重算范围"]', "all");
  await clickButton("预览历史重算");
  await act(() => resolvePreview({ ok: true, json: async () => historyPreview }));

  expect(container?.textContent).toContain("扫描 6 封");
  expect(container?.textContent).toContain("当前范围内没有需要更新的邮件");
  expect(container?.textContent).not.toContain("扫描 5 封");
  expect(buttonNamed("应用到历史邮件")).toBeUndefined();
});

test("reorders 3 rows accurately on drag-and-drop without off-by-one", async () => {
  const threeRuleSnapshot = {
    ...serverSnapshot,
    rules: [
      { id: "r1", enabled: true, type: "sender" as const, pattern: "a@example.com", match: "exact" as const, level: "P0" as const, mode: "fixed" as const, source: "user" as const },
      { id: "r2", enabled: true, type: "sender" as const, pattern: "b@example.com", match: "exact" as const, level: "P1" as const, mode: "fixed" as const, source: "user" as const },
      { id: "r3", enabled: true, type: "keyword" as const, pattern: "urgent", match: "contains" as const, level: "P2" as const, mode: "fixed" as const, source: "user" as const },
    ],
  };
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => threeRuleSnapshot })));
  await renderPanel();

  // Drag handle should be decorative span, not a dead button
  expect(container?.querySelector(".priority-rules-drag-handle")?.tagName).toBe("SPAN");

  // Drag 3rd -> 1st lands at index 0
  await act(async () => {
    container?.querySelector('[data-rule-row="r3"]')?.dispatchEvent(new Event("dragstart", { bubbles: true }));
    container?.querySelector('[data-rule-row="r1"]')?.dispatchEvent(new Event("drop", { bubbles: true }));
    await flush();
  });
  expect(ruleRows().map((row) => row.dataset.ruleRow)).toEqual(["r3", "r1", "r2"]);

  // Drag 1st -> 2nd lands at index 1
  await act(async () => {
    container?.querySelector('[data-rule-row="r3"]')?.dispatchEvent(new Event("dragstart", { bubbles: true }));
    container?.querySelector('[data-rule-row="r1"]')?.dispatchEvent(new Event("drop", { bubbles: true }));
    await flush();
  });
  expect(ruleRows().map((row) => row.dataset.ruleRow)).toEqual(["r1", "r3", "r2"]);
});

test("validates exact sender emails, duplicate semantic keys, and clears stale errors on cancel", async () => {
  const exactSnapshot = {
    ...serverSnapshot,
    rules: [
      { id: "r1", enabled: true, type: "sender" as const, pattern: "alice@example.com", match: "exact" as const, level: "P1" as const, mode: "fixed" as const, source: "user" as const },
      keywordRule,
    ],
  };
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      return { ok: false, status: 400, json: async () => ({ code: "INVALID_PRIORITY_RULES", message: "/secret/path" }) };
    }
    return { ok: true, json: async () => exactSnapshot };
  }));
  await renderPanel();

  // New sender rule rejects invalid email and wires error id into aria-describedby
  await clickButton("＋新增发件人规则");
  await changeField('[data-new-rule-field="pattern"]', "invalid-sender");
  // IME composing Enter/Escape must not submit or close the composer
  const newPatternInput = container!.querySelector<HTMLInputElement>('[data-new-rule-field="pattern"]')!;
  const composingEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  Object.defineProperty(composingEnter, "isComposing", { value: true });
  await act(async () => {
    newPatternInput.dispatchEvent(composingEnter);
  });
  expect(container?.querySelector("[data-new-rule]")).not.toBeNull();
  expect(container?.querySelector("#priority-new-rule-pattern-error")).toBeNull();
  const composingEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  Object.defineProperty(composingEsc, "isComposing", { value: true });
  await act(async () => {
    newPatternInput.dispatchEvent(composingEsc);
  });
  expect(container?.querySelector("[data-new-rule]")).not.toBeNull();

  // Even with a valid email, IME composition (isComposing and keyCode 229) must not submit the rule
  await changeField('[data-new-rule-field="pattern"]', "valid@example.com");
  const validComposingEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  Object.defineProperty(validComposingEnter, "isComposing", { value: true });
  await act(async () => {
    newPatternInput.dispatchEvent(validComposingEnter);
  });
  const legacyComposingEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  Object.defineProperty(legacyComposingEnter, "keyCode", { value: 229 });
  await act(async () => {
    newPatternInput.dispatchEvent(legacyComposingEnter);
  });
  expect(container?.querySelector("[data-new-rule]")).not.toBeNull();
  expect(container?.querySelector("#priority-new-rule-pattern-error")).toBeNull();
  expect(ruleRows()).toHaveLength(2);
  await changeField('[data-new-rule-field="pattern"]', "invalid-sender");

  await clickButton("添加规则");
  expect(container?.querySelector('[data-new-rule-field="pattern"]')?.getAttribute("aria-invalid")).toBe("true");
  expect(container?.querySelector('[data-new-rule-field="pattern"]')?.getAttribute("aria-describedby")).toContain("priority-new-rule-pattern-error");
  expect(container?.querySelector("#priority-new-rule-pattern-error")?.getAttribute("role")).toBe("alert");
  expect(ruleRows()).toHaveLength(2);

  // Duplicate sender rule rejected case-insensitively
  await changeField('[data-new-rule-field="pattern"]', "ALICE@EXAMPLE.COM");
  await clickButton("添加规则");
  expect(container?.querySelector(".priority-rules-new-rule-error")?.textContent).toContain("已存在相同类型与匹配内容的规则");
  await act(async () => {
    container?.querySelector<HTMLButtonElement>('[data-new-rule] [data-new-rule-action="cancel"]')?.click();
    await flush();
  });

  // Inline invalid exact sender disables save
  await changeField('[data-rule-row="r1"] [data-rule-field="pattern"]', "not-an-email");
  expect(container?.querySelector('[data-rule-row="r1"] [data-rule-field="pattern"]')?.getAttribute("aria-invalid")).toBe("true");
  expect(buttonNamed("保存更改")).toHaveProperty("disabled", true);

  // Restore valid pattern, trigger 400 INVALID_PRIORITY_RULES -> Chinese message without path, cancel clears error
  await changeField('[data-rule-row="r1"] [data-rule-field="pattern"]', "bob@example.com");
  expect(buttonNamed("保存更改")).toHaveProperty("disabled", false);
  await clickButton("保存更改");
  expect(container?.textContent).toContain("部分规则格式无效或存在重复");
  expect(container?.textContent).not.toContain("/secret/path");
  await clickButton("取消");
  expect(container?.textContent).not.toContain("部分规则格式无效或存在重复");
});

test("shows inline alert when history sender filter is invalid", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => serverSnapshot })));
  await renderPanel();

  await changeField('[aria-label="历史邮件发件人"]', "invalid-sender");
  const senderInput = container?.querySelector('[aria-label="历史邮件发件人"]');
  expect(senderInput?.getAttribute("aria-invalid")).toBe("true");
  const alert = container?.querySelector("#priority-rules-history-sender-error");
  expect(alert?.getAttribute("role")).toBe("alert");
  expect(buttonNamed("预览历史重算")).toHaveProperty("disabled", true);
});
