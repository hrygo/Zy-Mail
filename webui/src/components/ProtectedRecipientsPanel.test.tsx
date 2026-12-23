import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import {
  ProtectedRecipientsPanel,
  formatExpiryDate,
  isValidEntry,
  normalizeEntry,
} from "./ProtectedRecipientsPanel";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

const baseSnapshot = {
  schema_version: 1,
  available: true,
  status: "ready",
  policy_version: "1.0.0",
  expires_at: null,
  profile_present: true,
  recipients: ["first.protected@example.test", "second.protected@example.test"],
  history: ["1.0.0"],
};

const flush = async () => {
  // Drain the whole fetch/state chain, not just one microtask tick.
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const renderPanel = async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ProtectedRecipientsPanel />);
    await flush();
  });
};

const rows = () => Array.from(container?.querySelectorAll<HTMLElement>("[data-protected-recipient]") || []);
const rowLabels = () => rows().map((row) => row.dataset.protectedRecipient);
const buttonByText = (text: string) =>
  Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || []).find((button) =>
    button.textContent?.includes(text),
  );
const addInput = () => container?.querySelector<HTMLInputElement>("#protected-recipients-new-entry");
const filterInput = () => container?.querySelector<HTMLInputElement>('input[type="search"]');

/** Serve GET snapshots and record mutations, so the panel's re-read is observable. */
const stubApi = (
  options: { snapshot?: Record<string, unknown>; getStatus?: number; putStatus?: number; postStatus?: number } = {},
) => {
  let current = { ...baseSnapshot, ...(options.snapshot || {}) };
  const calls: Array<{ method: string; url: string; body: unknown; headers: Record<string, string> }> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method || "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, url: String(url), body, headers: (init?.headers || {}) as Record<string, string> });
    if (method === "PUT") {
      const status = options.putStatus ?? 200;
      if (status === 200) {
        current = { ...current, policy_version: "1.0.1", recipients: body.recipients, history: ["1.0.1", "1.0.0"] };
      }
      return { ok: status === 200, status, json: async () => ({ status: "installed", policy_version: "1.0.1", recipients: body.recipients }) };
    }
    if (method === "POST") {
      const status = options.postStatus ?? 200;
      if (status === 200) {
        current = { ...current, policy_version: body.version, recipients: ["first.protected@example.test"], history: ["1.0.1", "1.0.0"] };
      }
      return { ok: status === 200, status, json: async () => ({ status: "active", policy_version: body.version, recipients: current.recipients }) };
    }
    if (options.getStatus && options.getStatus !== 200) {
      return { ok: false, status: options.getStatus, json: async () => ({ code: "FORBIDDEN" }) };
    }
    return { ok: true, status: 200, json: async () => current };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
};

const typeInto = async (input: HTMLInputElement | HTMLTextAreaElement | null | undefined, value: string) => {
  await act(async () => {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  });
};

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

test("normalizes and validates addresses the same way the server does", () => {
  expect(normalizeEntry("  Team Lead <Lead@Example.Test> ")).toBe("lead@example.test");
  expect(normalizeEntry("VIP@Example.Test")).toBe("vip@example.test");
  expect(isValidEntry("vip@example.test")).toBe(true);
  expect(isValidEntry("example.test")).toBe(false);
  expect(isValidEntry("has space@example.test")).toBe(false);
  expect(isValidEntry("")).toBe(false);
});

test("lists the installed recipients with a plain-language scope notice", async () => {
  const { calls } = stubApi();

  await renderPanel();

  // The read endpoint hands back the operator's real addresses, so it is UI-header gated.
  expect(calls[0]).toMatchObject({ method: "GET", url: "/api/protected-recipients", headers: { "x-zymail-ui": "1" } });
  expect(container?.textContent).toContain("收件人保护");
  expect(container?.textContent).toContain("版本 1.0.0");
  expect(container?.textContent).toContain("2 人");
  // The list is a confirmation gate, never a silent block.
  expect(container?.textContent).toContain("需要你再确认一次，不是禁止发送");
  expect(rowLabels()).toEqual(["first.protected@example.test", "second.protected@example.test"]);
});

test("adds a normalized entry, flags duplicates, and rejects malformed input", async () => {
  stubApi();
  await renderPanel();

  await typeInto(addInput(), " New.Vip@Example.Test ");
  await act(async () => {
    buttonByText("添加")?.click();
    await flush();
  });
  expect(rowLabels()).toEqual(["first.protected@example.test", "new.vip@example.test", "second.protected@example.test"]);
  expect(container?.textContent).toContain("有未保存更改");

  await typeInto(addInput(), "FIRST.protected@example.test");
  await act(async () => {
    buttonByText("添加")?.click();
    await flush();
  });
  expect(container?.textContent).toContain("这个邮箱已经在名单里了");
  expect(rowLabels()).toHaveLength(3);

  await typeInto(addInput(), "not-an-address");
  await act(async () => {
    buttonByText("添加")?.click();
    await flush();
  });
  expect(container?.textContent).toContain("请输入完整的邮箱地址");
  expect(addInput()?.getAttribute("aria-invalid")).toBe("true");
});

test("removes an entry and can discard unsaved edits", async () => {
  stubApi();
  await renderPanel();

  await act(async () => {
    container?.querySelector<HTMLButtonElement>('[data-protected-recipient="first.protected@example.test"] button')?.click();
    await flush();
  });
  expect(rowLabels()).toEqual(["second.protected@example.test"]);

  await act(async () => {
    buttonByText("取消")?.click();
    await flush();
  });
  expect(rowLabels()).toEqual(["first.protected@example.test", "second.protected@example.test"]);
});

test("saves through the policy API and reports the new version", async () => {
  const { calls } = stubApi();
  await renderPanel();

  await typeInto(addInput(), "third.protected@example.test");
  await act(async () => {
    buttonByText("添加")?.click();
    await flush();
  });
  await act(async () => {
    buttonByText("保存更改")?.click();
    await flush();
  });

  const put = calls.find((call) => call.method === "PUT");
  expect(put?.url).toBe("/api/protected-recipients");
  expect(put?.body).toEqual({
    policy_version: "1.0.0",
    recipients: ["first.protected@example.test", "second.protected@example.test", "third.protected@example.test"],
  });
  // The panel re-reads the authoritative list instead of trusting its draft.
  expect(calls.filter((call) => call.method === "GET")).toHaveLength(2);
  expect(container?.textContent).toContain("当前版本 1.0.1");
  expect(container?.textContent).not.toContain("有未保存更改");
});

test("surfaces a concurrent edit as a reloadable conflict", async () => {
  stubApi({ putStatus: 409 });
  await renderPanel();

  await typeInto(addInput(), "third.protected@example.test");
  await act(async () => {
    buttonByText("添加")?.click();
    await flush();
  });
  await act(async () => {
    buttonByText("保存更改")?.click();
    await flush();
  });

  expect(container?.textContent).toContain("名单已在别处更新");
  expect(buttonByText("重新加载最新名单")).toBeDefined();
});

test("keeps an expired policy read-only", async () => {
  stubApi({ snapshot: { status: "expired", expires_at: "2026-01-01T00:00:00.000Z" } });
  await renderPanel();

  expect(container?.textContent).toContain("已过有效期");
  expect(addInput()?.disabled).toBe(true);
  expect(buttonByText("保存更改")?.disabled).toBe(true);

  await typeInto(addInput(), "third.protected@example.test");
  expect(rowLabels()).toHaveLength(2);
});

test("treats an absent policy as read-only instead of an empty list", async () => {
  stubApi({ snapshot: { available: false, status: "unavailable", policy_version: null, recipients: [], history: [] } });
  await renderPanel();

  // No policy installed is a normal state for a user without the private package,
  // so it must not read like a broken service.
  expect(container?.textContent).toContain("本机还没有收件人保护策略");
  expect(container?.textContent).not.toContain("暂时无法读取名单");
  expect(rows()).toHaveLength(0);
  expect(addInput()?.disabled).toBe(true);
});

test("stays read-only when the server refuses to hand over the list", async () => {
  stubApi({ getStatus: 403 });
  await renderPanel();

  expect(container?.textContent).toContain("暂时无法读取名单");
  expect(rows()).toHaveLength(0);
  expect(addInput()?.disabled).toBe(true);
  expect(buttonByText("保存更改")?.disabled).toBe(true);
});

test("filters long lists and supports loading more beyond the initial render cap", async () => {
  const many = Array.from({ length: 305 }, (_, index) => `member${String(index).padStart(3, "0")}@example.test`);
  stubApi({ snapshot: { recipients: many } });
  await renderPanel();

  expect(rows()).toHaveLength(300);
  expect(container?.textContent).toContain("已显示 300 / 305 条");

  const loadMoreBtn = buttonByText("加载更多（剩余 5 条）");
  expect(loadMoreBtn).toBeTruthy();
  await act(async () => {
    loadMoreBtn?.click();
  });
  expect(rows()).toHaveLength(305);

  await typeInto(filterInput(), "member304");
  expect(rowLabels()).toEqual(["member304@example.test"]);
});

test("supports batch import summary, undo remove, and navigation guard when dirty", async () => {
  stubApi({ snapshot: { recipients: ["alice@example.test"] } });
  let latestGuard: (() => Promise<boolean>) | null = null;
  await act(async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    root.render(<ProtectedRecipientsPanel onNavigationGuardChange={(guard) => { latestGuard = guard; }} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Batch import
  const toggleBtn = buttonByText("批量导入");
  await act(async () => {
    toggleBtn?.click();
  });
  const textarea = container?.querySelector("#protected-recipients-batch-input") as HTMLTextAreaElement;
  await typeInto(textarea, "Alice <alice@example.test>, bob@example.test; invalid-email\ncarol@example.test");
  await act(async () => {
    buttonByText("解析并导入")?.click();
  });
  expect(container?.textContent).toContain("新增 2 条 / 跳过重复 1 条 / 格式无效 1 条");
  expect(rowLabels()).toEqual(["alice@example.test", "bob@example.test", "carol@example.test"]);

  // Undo remove
  const removeBob = container?.querySelector('button[aria-label="从名单移除 bob@example.test"]') as HTMLButtonElement;
  await act(async () => {
    removeBob?.click();
  });
  expect(rowLabels()).toEqual(["alice@example.test", "carol@example.test"]);
  await act(async () => {
    buttonByText("撤销移除")?.click();
  });
  expect(rowLabels()).toEqual(["alice@example.test", "bob@example.test", "carol@example.test"]);

  // Navigation guard prompt when dirty
  expect(latestGuard).not.toBeNull();
  let guardResult: boolean | undefined;
  await act(async () => {
    const promise = latestGuard!();
    void promise.then((value) => { guardResult = value; });
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("当前页面有未保存的更改，确定放弃并离开吗？");
  await act(async () => {
    buttonByText("放弃更改并离开")?.click();
    await Promise.resolve();
  });
  expect(guardResult).toBe(true);
});

test("restores an earlier version through the rollback endpoint", async () => {
  const { calls } = stubApi({ snapshot: { policy_version: "1.0.1", history: ["1.0.1", "1.0.0"] } });
  await renderPanel();

  await act(async () => {
    buttonByText("恢复到此版本")?.click();
    await flush();
  });

  const post = calls.find((call) => call.method === "POST");
  expect(post?.url).toBe("/api/protected-recipients/rollback");
  expect(post?.body).toEqual({ version: "1.0.0" });
  expect(container?.textContent).toContain("已恢复到版本 1.0.0");
});

test("keeps a confirmed save successful when the follow-up re-read fails", async () => {
  let reads = 0;
  const puts: Array<unknown> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if ((init?.method || "GET") === "PUT") {
      const body = JSON.parse(String(init?.body));
      puts.push(body);
      return { ok: true, status: 200, json: async () => ({ status: "installed", policy_version: "1.0.1", recipients: body.recipients }) };
    }
    reads += 1;
    // Only the first GET (the panel load) succeeds; the post-save re-read fails.
    if (reads > 1) throw new Error("connection reset");
    return { ok: true, status: 200, json: async () => ({ ...baseSnapshot }) };
  }));
  await renderPanel();

  await act(async () => {
    buttonByText("移除")?.click();
    await flush();
  });
  await act(async () => {
    buttonByText("保存更改")?.click();
    await flush();
  });

  expect(puts).toHaveLength(1);
  expect(container?.textContent).toContain("已保存");
  expect(container?.textContent).toContain("当前版本 1.0.1");
  // A failed re-read is not a failed save, and it must not leave the panel looking unsaved.
  expect(container?.textContent).not.toContain("保存保护名单失败");
  expect(container?.textContent).not.toContain("有未保存更改");
  expect(buttonByText("重新加载名单")).toBeDefined();
});

test("confirms an empty list before it removes protection for everyone", async () => {
  const { calls } = stubApi();
  await renderPanel();

  for (const entry of ["first.protected@example.test", "second.protected@example.test"]) {
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>(`[data-protected-recipient="${entry}"] button`)
        ?.click();
      await flush();
    });
  }
  await act(async () => {
    buttonByText("保存更改")?.click();
    await flush();
  });

  expect(calls.some((call) => call.method === "PUT")).toBe(false);
  expect(container?.textContent).toContain("名单会变成空的");

  await act(async () => {
    buttonByText("确认清空并保存")?.click();
    await flush();
  });

  const put = calls.find((call) => call.method === "PUT");
  expect(put?.body).toEqual({ policy_version: "1.0.0", recipients: [] });
  expect(container?.textContent).toContain("名单是空的");
});

test("shows the policy expiry date so a fail-closed deadline is not a surprise", async () => {
  expect(formatExpiryDate("2026-12-31T00:00:00.000Z")).toBe("2026-12-31");
  expect(formatExpiryDate("2026-12-31T20:00:00.000Z")).toBe("2027-01-01");
  expect(formatExpiryDate(null)).toBeNull();
  expect(formatExpiryDate("not-a-date")).toBeNull();

  stubApi({ snapshot: { expires_at: "2026-12-31T00:00:00.000Z" } });
  await renderPanel();
  expect(container?.textContent).toContain("有效期至 2026-12-31");
});

test("marks a policy that already expired instead of only showing the date", async () => {
  stubApi({ snapshot: { status: "expired", expires_at: "2026-01-01T00:00:00.000Z" } });
  await renderPanel();
  expect(container?.textContent).toContain("已于 2026-01-01");
});

test("distinguishes a refused rollback from a failed save", async () => {
  const { calls } = stubApi({ snapshot: { policy_version: "1.0.1", history: ["1.0.1", "1.0.0"] }, postStatus: 409 });
  await renderPanel();

  await act(async () => {
    buttonByText("恢复到此版本")?.click();
    await flush();
  });

  expect(calls.some((call) => call.method === "POST")).toBe(true);
  expect(container?.textContent).toContain("名单已在别处更新");
  expect(container?.textContent).not.toContain("保存保护名单失败");
});

test("allows one-click initialization of an empty default policy when absent", async () => {
  let initialized = false;
  const calls: Array<{ method: string; url: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method || "GET";
    calls.push({ method, url });
    if (method === "POST" && url === "/api/protected-recipients/initialize") {
      initialized = true;
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: "installed", policy_version: "1.0.0", recipients: [] }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => (initialized
        ? { schema_version: 1, available: true, status: "ready", policy_version: "1.0.0", expires_at: null, profile_present: true, recipients: [], history: ["1.0.0"] }
        : { schema_version: 1, available: false, status: "unavailable", policy_version: null, expires_at: null, profile_present: true, recipients: [], history: [] }),
    };
  }));

  await renderPanel();
  expect(container?.textContent).toContain("本机还没有收件人保护策略");
  expect(addInput()?.disabled).toBe(true);

  const initBtn = buttonByText("初始化空名单");
  expect(initBtn).not.toBeNull();
  await act(async () => {
    initBtn?.click();
    await flush();
  });

  expect(calls.some((call) => call.method === "POST" && call.url === "/api/protected-recipients/initialize")).toBe(true);
  expect(addInput()?.disabled).toBe(false);
  expect(container?.textContent).toContain("名单是空的");
});

test("keeps a corrupted policy fail-closed without offering one-click initialization", async () => {
  stubApi({ snapshot: { available: false, status: "invalid", policy_version: null, recipients: [], history: [] } });
  await renderPanel();

  expect(container?.textContent).toContain("本机收件人保护策略已损坏或格式无效");
  expect(buttonByText("初始化空名单")).toBeUndefined();
  expect(addInput()?.disabled).toBe(true);
});
