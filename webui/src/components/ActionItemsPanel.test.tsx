import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ActionItemsPanel } from "./ActionItemsPanel";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

test("filters, completes directly with undo toast, and keeps delete behind overflow menu", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
    if (options?.method === "POST") return Promise.resolve({ ok: true, json: async () => ({ actionItem: { id: 1, status: "done", version: 5 }, feishu: "not_attempted", warning: null }) });
    if (options?.method === "PATCH") return Promise.resolve({ ok: true, json: async () => ({ actionItem: { id: 1, status: "pending", version: 6 } }) });
    if (url.includes("/api/emails/7")) return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 7, subject: "Budget mail", from_name: "Alice", date: "2026-08-09", body_text: "Please approve the Q3 budget." }) });
    return Promise.resolve({ ok: true, json: async () => ({ items: [{ id: 1, version: 4, description: "Approve budget", deadline: "2026-08-10", priority: "high", status: "pending", feishu_linked: true, email_id: 7, subject: "Budget mail", from_name: "Alice", date: "2026-08-09" }] }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  const onSelectMailById = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ActionItemsPanel onSelectMailById={onSelectMailById} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("Approve budget");
  const sourceLink = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("Budget mail"));
  await act(async () => {
    sourceLink?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const preview = document.querySelector("[data-testid='action-item-mail-preview']");
  expect(preview?.textContent).toContain("Please approve the Q3 budget.");
  const openInboxBtn = Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.includes("在收件箱中打开"));
  await act(async () => openInboxBtn?.click());
  expect(onSelectMailById).toHaveBeenCalledWith(7);

  // Delete is folded into the overflow menu
  expect(container.querySelector('button[aria-label="删除行动项“Approve budget”"]')).toBeNull();
  await act(async () => container!.querySelector<HTMLButtonElement>('[data-testid="action-item-more-1"]')?.click());
  const deleteButton = container.querySelector<HTMLButtonElement>('button[aria-label="删除行动项“Approve budget”"]');
  expect(deleteButton).not.toBeNull();
  await act(async () => container!.querySelector<HTMLButtonElement>('[data-testid="action-item-more-1"]')?.click());

  const completeButton = container.querySelector<HTMLButtonElement>('button[aria-label="将行动项“Approve budget”标记为已完成"]');
  expect(completeButton).not.toBeNull();
  expect(completeButton?.className).toContain("action-item__complete-button");
  await act(async () => {
    completeButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const postCall = fetchMock.mock.calls.find(([, options]) => options?.method === "POST");
  expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({ version: 4 });
  const undoToast = container.querySelector('[data-testid="action-items-undo-toast"]');
  expect(undoToast).not.toBeNull();
  expect(undoToast?.textContent).toContain("飞书任务不会自动联动");
  // Clicking undo restores the item to pending with updated version
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="action-items-undo-btn"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const undoPatchCall = fetchMock.mock.calls.find(([, options]) => options?.method === "PATCH");
  expect(JSON.parse(String(undoPatchCall?.[1]?.body))).toEqual({ status: "pending", version: 5 });
});

test("review filter requests handled-source pending actions and keeps completion per item", async () => {
  const fetchMock = vi.fn(async (url: string, _options?: RequestInit) => ({ ok: true, json: async () => ({ items: url.includes("source_triage=handled") ? [{ id: 9, version: 0, email_id: 7, description: "遗留核对", status: "pending", subject: "已处理来源" }] : [] }) }));
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root?.render(<ActionItemsPanel />); await Promise.resolve(); });
  const reviewToggle = Array.from(container.querySelectorAll("button")).find((button) => button.getAttribute("aria-label") === "只看邮件已处理、待办仍未完成");
  expect(reviewToggle).toBeDefined();
  expect(reviewToggle?.getAttribute("aria-pressed")).toBe("false");
  await act(async () => { reviewToggle?.click(); await Promise.resolve(); });
  expect(reviewToggle?.getAttribute("aria-pressed")).toBe("true");
  expect(reviewToggle?.className).toContain("action-items-filter-toggle--active");
  expect(fetchMock.mock.calls.some(([url]) => url.includes("source_triage=handled"))).toBe(true);
  expect(container.textContent).toContain("遗留核对");
  expect(container.textContent).toContain("邮件已处理不等于待办已完成");
  expect(reviewToggle?.textContent?.replace(/\s+/g, " ").trim()).toContain("遗留待办");
  expect(reviewToggle?.getAttribute("aria-describedby")).toBe("action-items-review-hint");
  const plan = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("安排今天继续跟进"));
  await act(async () => { plan?.click(); await Promise.resolve(); });
  const planCall = fetchMock.mock.calls.find(([url, options]) => String(url).endsWith("/9") && options?.method === "PATCH");
  expect(JSON.parse(String(planCall?.[1]?.body))).toMatchObject({ version: 0, planned_for: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  await act(async () => container!.querySelector<HTMLButtonElement>('[data-testid="action-item-more-9"]')?.click());
  const skip = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("跳过 / 不需要"));
  await act(async () => skip?.click());
  const confirm = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("确认跳过"));
  await act(async () => { confirm?.click(); await Promise.resolve(); });
  const skipCall = fetchMock.mock.calls.find(([url, options]) => String(url).endsWith("/9") && options?.method === "PATCH" && String(options.body).includes("skipped"));
  expect(JSON.parse(String(skipCall?.[1]?.body))).toMatchObject({ status: "skipped", version: 0 });
});

test('ordinary pending items can be skipped and a version conflict refreshes without overwriting',async()=>{
  const fetchMock=vi.fn(async(_url:string,options?:RequestInit)=>options?.method==='PATCH'
    ?{ok:false,status:409,json:async()=>({code:'VERSION_CONFLICT'})}
    :{ok:true,status:200,json:async()=>({items:[{id:15,version:3,email_id:7,description:'无需再跟进',status:'pending'}]})});
  vi.stubGlobal('fetch',fetchMock);container=document.createElement('div');document.body.append(container);root=createRoot(container);
  await act(async()=>{root?.render(<ActionItemsPanel/>);await Promise.resolve();});
  await act(async () => container!.querySelector<HTMLButtonElement>('[data-testid="action-item-more-15"]')?.click());
  const skip=Array.from(container.querySelectorAll('button')).find(b=>b.textContent?.includes('跳过 / 不需要'));
  expect(skip).toBeDefined();await act(async()=>skip?.click());
  await act(async()=>{Array.from(container!.querySelectorAll('button')).find(b=>b.textContent?.includes('确认跳过'))?.click();await Promise.resolve();});
  const patch=fetchMock.mock.calls.find(([,options])=>options?.method==='PATCH');
  expect(JSON.parse(String(patch?.[1]?.body))).toEqual({status:'skipped',version:3});
  expect(container.textContent).toContain('已刷新');
  expect(fetchMock.mock.calls.filter(([,options])=>!options?.method)).toHaveLength(2);
});

test("replied-only filter requests answered-source pending actions and clears the handled review", async () => {
  const fetchMock = vi.fn(async (url: string, _options?: RequestInit) => ({ ok: true, json: async () => ({ items: url.includes("replied_only=true") ? [{ id: 11, version: 0, email_id: 7, description: "已回复仍未关闭", status: "pending", subject: "已回复来源" }] : [] }) }));
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root?.render(<ActionItemsPanel />); await Promise.resolve(); });
  const repliedToggle = Array.from(container.querySelectorAll("button")).find((button) => button.getAttribute("aria-label") === "只看已回复、待办仍未完成");
  expect(repliedToggle).toBeDefined();
  expect(repliedToggle?.getAttribute("aria-pressed")).toBe("false");
  await act(async () => { repliedToggle?.click(); await Promise.resolve(); });
  expect(repliedToggle?.getAttribute("aria-pressed")).toBe("true");
  expect(fetchMock.mock.calls.some(([url]) => url.includes("replied_only=true"))).toBe(true);
  expect(fetchMock.mock.calls.some(([url]) => url.includes("source_triage=handled"))).toBe(false);
  expect(container.textContent).toContain("已回复仍未关闭");
  expect(repliedToggle?.getAttribute("aria-describedby")).toBe("action-items-replied-hint");
});

test("mail-context entry shows only that source's pending work and can return to all", async () => {
  const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => ({ items: url.includes("email_id=7") ? [{ id: 9, email_id: 7, version: 0, description: "当前邮件的工作", status: "pending" }] : [] }) }));
  vi.stubGlobal("fetch", fetchMock);
  const onClearSource = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root?.render(<ActionItemsPanel sourceEmailId={7} onClearSource={onClearSource} />); await Promise.resolve(); });
  expect(fetchMock.mock.calls.some(([url]) => url.includes("email_id=7"))).toBe(true);
  expect(container.textContent).toContain("当前邮件的工作");
  const clear = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("查看全部待办"));
  await act(async () => clear?.click());
  expect(onClearSource).toHaveBeenCalledTimes(1);
});

test("a late mail-specific response cannot replace the all-actions view", async () => {
  let resolveMail!: (value: { ok: boolean; json: () => Promise<{ items: unknown[] }> }) => void;
  vi.stubGlobal("fetch", vi.fn((url: string) => url.includes("email_id=7")
    ? new Promise((resolve) => { resolveMail = resolve; })
    : Promise.resolve({ ok: true, json: async () => ({ items: [] }) })));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<ActionItemsPanel sourceEmailId={7} />));
  await act(async () => { root?.render(<ActionItemsPanel sourceEmailId={null} />); await Promise.resolve(); });
  await act(async () => resolveMail({ ok: true, json: async () => ({ items: [{ id: 9, email_id: 7, description: "过期邮件待办", status: "pending" }] }) }));
  expect(container.textContent).not.toContain("过期邮件待办");
});

test("refreshes action items list when clicking the refresh button", async () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ items: [] }) }));
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root?.render(<ActionItemsPanel />); await Promise.resolve(); });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const refreshButton = Array.from(container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === "刷新待办");
  expect(refreshButton).toBeDefined();
  await act(async () => { refreshButton?.click(); await Promise.resolve(); });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("paginates action items list and handles navigation", async () => {
  const dummyItems = Array.from({ length: 25 }, (_, i) => ({
    id: i + 1,
    version: 1,
    description: `Action Item ${i + 1}`,
    priority: "normal" as const,
    status: "pending" as const,
    email_id: 100 + i,
    subject: `Mail ${i + 1}`,
  }));

  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ items: dummyItems }) }));
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root?.render(<ActionItemsPanel />); await Promise.resolve(); });

  expect(container.textContent).toContain("Action Item 1");
  expect(container.textContent).toContain("Action Item 10");
  expect(container.textContent).not.toContain("Action Item 11");
  expect(container.textContent).toContain("1-10");
  expect(container.textContent).toContain("25 项");
  expect(container.textContent).toContain("/3");

  const nextButton = Array.from(container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === "下一页");
  expect(nextButton).toBeDefined();
  await act(async () => { nextButton?.click(); await Promise.resolve(); });

  expect(container.textContent).not.toContain("Action Item 10");
  expect(container.textContent).toContain("Action Item 11");
  expect(container.textContent).toContain("Action Item 20");
  const pageInput = container.querySelector(".pagination-page-input") as HTMLInputElement;
  expect(pageInput?.value).toBe("2");

  const lastButton = Array.from(container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === "末页");
  expect(lastButton).toBeDefined();
  await act(async () => { lastButton?.click(); await Promise.resolve(); });

  expect(container.textContent).toContain("Action Item 21");
  expect(container.textContent).toContain("Action Item 25");
  expect((container.querySelector(".pagination-page-input") as HTMLInputElement)?.value).toBe("3");

  const pageSizeSelect = container.querySelector("select[aria-label='每页条数']") as HTMLSelectElement;
  expect(pageSizeSelect).toBeDefined();
  await act(async () => {
    pageSizeSelect.value = "20";
    pageSizeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });

  expect(container.textContent).toContain("Action Item 1");
  expect(container.textContent).toContain("Action Item 20");
  expect(container.textContent).not.toContain("Action Item 21");
  expect(container.textContent).toContain("/2");
});

test("sends version in DELETE body, handles 409 warning, and styles errors distinctly with dismiss", async () => {
  let deleteAttempt = 0;
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === "DELETE") {
      deleteAttempt += 1;
      if (deleteAttempt === 1) {
        return { ok: false, status: 400, json: async () => ({ message: "Bad request payload" }) };
      }
      return { ok: false, status: 409, json: async () => ({ code: "VERSION_CONFLICT" }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [{ id: 42, version: 7, description: "整理纪要", priority: "high", status: "pending", email_id: 101 }],
      }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ActionItemsPanel />);
    await Promise.resolve();
  });

  const openDelete = async () => {
    await act(async () => container!.querySelector<HTMLButtonElement>('[data-testid="action-item-more-42"]')?.click());
    const deleteBtn = container!.querySelector<HTMLButtonElement>('button[aria-label="删除行动项“整理纪要”"]');
    await act(async () => deleteBtn?.click());
    const confirmBtn = Array.from(container!.querySelectorAll("button")).find((b) => b.textContent?.trim() === "删除");
    await act(async () => {
      confirmBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  await openDelete();
  const deleteCall = fetchMock.mock.calls.find(([, init]) => init?.method === "DELETE");
  expect(JSON.parse(String(deleteCall?.[1]?.body))).toEqual({ version: 7 });
  const errorBanner = container.querySelector(".action-items-message--error");
  expect(errorBanner?.getAttribute("role")).toBe("alert");
  expect(errorBanner?.textContent).toContain("Bad request payload");

  const dismiss = container.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]');
  await act(async () => dismiss?.click());
  expect(container.querySelector(".action-items-message")).toBeNull();

  await openDelete();
  expect(container.querySelector(".action-items-message--warning")?.textContent).toContain("已刷新");
});

test("preview reads text_body, formats JSON to_list, hides open-inbox on 404, and cleans non-Feishu copy", async () => {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes("/api/emails/101")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 101,
          subject: "季度预算确认",
          from_name: "Alice",
          to_list: JSON.stringify(["bob@example.com", "carol@example.com"]),
          text_body: "请于本周五前回复。",
          date: "2026-08-09T09:00:00+08:00",
        }),
      };
    }
    if (url.includes("/api/emails/404")) {
      return { ok: false, status: 404, json: async () => ({ message: "not found" }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          {
            id: 51,
            version: 1,
            description: "回复预算确认",
            priority: "high",
            status: "pending",
            deadline: "2020-01-01",
            email_id: 101,
            subject: "季度预算确认",
          },
          {
            id: 52,
            version: 1,
            description: "缺失原邮件待办",
            priority: "normal",
            status: "pending",
            email_id: 404,
            subject: "已删除邮件",
          },
        ],
      }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ActionItemsPanel onSelectMailById={vi.fn()} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Priority text badges, overdue text, and regular 安排今天 button
  expect(container.textContent).toContain("高优");
  expect(container.textContent).toContain("普通");
  expect(container.textContent).toContain("已逾期");
  expect(Array.from(container.querySelectorAll("button")).some((b) => b.textContent?.trim() === "安排今天")).toBe(true);

  // Ready preview reads text_body and JSON to_list
  const validSource = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("季度预算确认"));
  await act(async () => {
    validSource?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const preview = document.querySelector("[data-testid='action-item-mail-preview']");
  expect(preview?.textContent).toContain("请于本周五前回复。");
  expect(preview?.textContent).toContain("bob@example.com、carol@example.com");
  expect(Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.includes("在收件箱中打开"))).toBe(true);

  // Close and open 404 preview -> hide 在收件箱中打开
  const closeDrawer = document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]');
  await act(async () => closeDrawer?.click());
  const missingSource = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("已删除邮件"));
  await act(async () => {
    missingSource?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.includes("在收件箱中打开"))).toBe(false);

  // Non-Feishu direct completion shows undo toast without raw pending/done enums
  const completeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="将行动项“回复预算确认”标记为已完成"]');
  await act(async () => {
    completeBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="action-items-undo-toast"]')).not.toBeNull();
  expect(container.textContent).not.toContain("pending");
  expect(container.textContent).not.toContain("done");
});

test("empty filtered state provides a reset button that clears active filters", async () => {
  const fetchMock = vi.fn(async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => ({ items: url.includes("replied_only=true") ? [] : [{ id: 1, version: 1, description: "全部可见", status: "pending" }] }),
  }));
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ActionItemsPanel />);
    await Promise.resolve();
  });

  const repliedToggle = container.querySelector<HTMLButtonElement>('button[aria-label="只看已回复、待办仍未完成"]');
  await act(async () => {
    repliedToggle?.click();
    await Promise.resolve();
  });
  const resetBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === "重置筛选");
  expect(resetBtn).toBeDefined();
  await act(async () => {
    resetBtn?.click();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("全部可见");
});

test("groups pending actions by time horizon, supports bulk plan today, and handles J/K/E/T shortcuts", async () => {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const fetchMock = vi.fn(async (_url: string, options?: RequestInit) => {
    if (options?.method === "POST") return { ok: true, status: 200, json: async () => ({ actionItem: { id: 1, status: "done", version: 2 } }) };
    if (options?.method === "PATCH") return { ok: true, status: 200, json: async () => ({ actionItem: { status: "pending", version: 2 } }) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          { id: 1, version: 1, description: "逾期任务", deadline: "2020-01-01", priority: "high", status: "pending" },
          { id: 2, version: 1, description: "今日任务", deadline: today, priority: "normal", status: "pending" },
          { id: 3, version: 1, description: "后续任务", deadline: "2099-01-01", priority: "normal", status: "pending" },
        ],
      }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ActionItemsPanel />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const groupHeaders = Array.from(container.querySelectorAll(".action-items-group__title")).map((el) => el.textContent?.trim());
  expect(groupHeaders).toEqual(["已逾期", "今日到期", "后续跟进"]);

  // J focuses first item, E completes directly
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
  });
  expect(container.querySelector(".action-item-card--focused")?.textContent).toContain("逾期任务");
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/1/complete") && init?.method === "POST")).toBe(true);

  // Bulk selection toggle reveals bulk bar & checkboxes
  expect(container.querySelector(".action-items-bulk-bar")).toBeNull();
  await act(async () => container!.querySelector<HTMLButtonElement>('[data-testid="action-items-bulk-toggle"]')?.click());
  expect(container.querySelector(".action-items-bulk-bar")).not.toBeNull();
  const selectThird = container.querySelector<HTMLInputElement>('input[aria-label="选择行动项“后续任务”"]');
  await act(async () => selectThird?.click());
  const bulkPlanBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === "批量安排今天");
  await act(async () => {
    bulkPlanBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/3") && init?.method === "PATCH" && String(init.body).includes(today))).toBe(true);
});

test("offers 回复原信 in evidence drawer for non-spam mails, hides for spam, and supports ⌘Z undo with pause-on-hover bar", async () => {
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === "POST") return { ok: true, status: 200, json: async () => ({ actionItem: { id: 1, status: "done", version: 5 } }) };
    if (options?.method === "PATCH") return { ok: true, status: 200, json: async () => ({ actionItem: { id: 1, status: "pending", version: 6 } }) };
    if (url.includes("/api/emails/7")) {
      return { ok: true, status: 200, json: async () => ({ id: 7, subject: "Normal mail", from_name: "Alice", level: "P0", date: "2026-08-09", body_text: "Need reply." }) };
    }
    if (url.includes("/api/emails/8")) {
      return { ok: true, status: 200, json: async () => ({ id: 8, subject: "Spam mail", from_name: "Spammer", triage_state: "spam", date: "2026-08-09", body_text: "Ignored." }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          { id: 1, version: 4, description: "Reply normal", priority: "high", status: "pending", email_id: 7, subject: "Normal mail" },
          { id: 2, version: 1, description: "Check spam", priority: "normal", status: "pending", email_id: 8, subject: "Spam mail" },
        ],
      }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);
  const onOpenHumanCompose = vi.fn();

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ActionItemsPanel onSelectMailById={vi.fn()} onOpenHumanCompose={onOpenHumanCompose} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Non-spam mail shows 回复原信
  const normalSource = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Normal mail"));
  await act(async () => {
    normalSource?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const replyBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "回复原信");
  expect(replyBtn).toBeDefined();
  await act(async () => replyBtn?.click());
  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 7, replyScope: "sender" });

  // Spam mail hides 回复原信
  const spamSource = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Spam mail"));
  await act(async () => {
    spamSource?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "回复原信")).toBe(false);
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());

  // Complete item, verify countdown bar pauses on hover, and undo via Meta+Z
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('button[aria-label="将行动项“Reply normal”标记为已完成"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const toast = container.querySelector('[data-testid="action-items-undo-toast"]')!;
  expect(toast.querySelector(".action-items-undo-toast__progress")).not.toBeNull();
  await act(async () => {
    toast.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  expect(toast.classList.contains("action-items-undo-toast--paused")).toBe(true);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  const undoPatch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
  expect(JSON.parse(String(undoPatch?.[1]?.body))).toEqual({ status: "pending", version: 5 });
});

test("supports undo toast with ⌘Z keycap for plan_today and shows thread count in source preview", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH") {
      return { ok: true, status: 200, json: async () => ({ item: { id: 81, version: 3 } }) };
    }
    if (url.includes("/api/emails/88/thread")) {
      return { ok: true, status: 200, json: async () => ({ count: 4, emails: [] }) };
    }
    if (url.includes("/api/emails/88")) {
      return { ok: true, status: 200, json: async () => ({ id: 88, subject: "Thread mail", from_name: "Bob", date: "2026-08-10", body_text: "Thread body" }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [{ id: 81, version: 2, description: "Follow up", priority: "normal", status: "pending", email_id: 88, subject: "Thread mail", planned_for: null }],
      }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ActionItemsPanel onSelectMailById={vi.fn()} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const srcBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Thread mail"));
  await act(async () => {
    srcBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(document.body.textContent).toContain("会话共 4 封");
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());

  const planBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === "安排今天");
  await act(async () => {
    planBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const toast = container.querySelector('[data-testid="action-items-undo-toast"]');
  expect(toast?.textContent).toContain("⌘Z");
  await act(async () => {
    toast?.querySelector<HTMLButtonElement>('[data-testid="action-items-undo-btn"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
  expect(patches).toHaveLength(2);
  expect(JSON.parse(String(patches[1]?.[1]?.body))).toEqual({ planned_for: null, version: 3 });
});

test("R2-M04: focusTodoId switches filter from pending to all for done/skipped items, highlights, scrolls, and consumes focus", async () => {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes("status=all")) {
      return {
        ok: true,
        json: async () => ({
          items: [
            { id: 101, version: 1, email_id: 7, description: "未完成事项", status: "pending", priority: "normal" },
            { id: 202, version: 2, email_id: 8, description: "Agent 已完成待办", status: "done", priority: "high" },
          ],
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        items: [
          { id: 101, version: 1, email_id: 7, description: "未完成事项", status: "pending", priority: "normal" },
        ],
      }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);

  const scrollSpy = vi.fn();
  const origScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollSpy;

  const onConsumeFocusTodo = vi.fn();
  try {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<ActionItemsPanel focusTodoId={202} onConsumeFocusTodo={onConsumeFocusTodo} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    // Second render cycle after reload + status widens from pending -> all
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("status=pending"))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("status=all"))).toBe(true);

    const allRadio = container.querySelector<HTMLInputElement>('input[name="action-items-status"][value="all"]');
    expect(allRadio?.checked).toBe(true);

    const targetCard = container.querySelector<HTMLDivElement>('[data-action-item-id="202"]');
    expect(targetCard).not.toBeNull();
    expect(targetCard?.className).toContain("action-item-card--focused");
    expect(targetCard?.getAttribute("data-focused")).toBe("true");
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(onConsumeFocusTodo).toHaveBeenCalledTimes(1);
  } finally {
    Element.prototype.scrollIntoView = origScrollIntoView;
  }
});

test("R3-B11: already mounted on status=all triggers one reload when focusTodoId arrives and highlights new todo", async () => {
  let fetchCount = 0;
  const fetchMock = vi.fn(async () => {
    fetchCount += 1;
    if (fetchCount <= 2) {
      return {
        ok: true,
        json: async () => ({
          items: [
            { id: 101, version: 1, email_id: 7, description: "旧待办", status: "pending", priority: "normal" },
          ],
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        items: [
          { id: 101, version: 1, email_id: 7, description: "旧待办", status: "pending", priority: "normal" },
          { id: 303, version: 1, email_id: 9, description: "新建待办", status: "pending", priority: "high" },
        ],
      }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);

  const onConsumeFocusTodo = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ActionItemsPanel focusTodoId={null} onConsumeFocusTodo={onConsumeFocusTodo} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Switch to status="all" first
  const allRadio = container.querySelector<HTMLInputElement>('input[name="action-items-status"][value="all"]')!;
  await act(async () => {
    allRadio.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const callsBeforeFocus = fetchMock.mock.calls.length;

  // Now simulate newly created todo #303 while already on status="all"
  await act(async () => {
    root?.render(<ActionItemsPanel focusTodoId={303} onConsumeFocusTodo={onConsumeFocusTodo} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock.mock.calls.length).toBe(callsBeforeFocus + 1);
  const targetCard = container.querySelector<HTMLDivElement>('[data-action-item-id="303"]');
  expect(targetCard).not.toBeNull();
  expect(targetCard?.getAttribute("data-focused")).toBe("true");
  expect(onConsumeFocusTodo).toHaveBeenCalledTimes(1);
});

test("R3-N08: focusTodoId jumps to page 2 when needed and never loops on permanently missing ID", async () => {
  const manyItems = Array.from({ length: 12 }, (_, idx) => ({
    id: idx + 1,
    version: 1,
    email_id: 100 + idx,
    description: `待办事项 #${idx + 1}`,
    status: "pending" as const,
    priority: "normal" as const,
  }));
  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => ({ items: manyItems }),
  }));
  vi.stubGlobal("fetch", fetchMock);

  const onConsumeFocusTodo = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ActionItemsPanel focusTodoId={12} onConsumeFocusTodo={onConsumeFocusTodo} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const page2Card = container.querySelector<HTMLDivElement>('[data-action-item-id="12"]');
  expect(page2Card).not.toBeNull();
  expect(page2Card?.getAttribute("data-focused")).toBe("true");
  expect(onConsumeFocusTodo).toHaveBeenCalledTimes(1);

  // Permanently missing ID: max 1 reload + 1 widen (total 2 extra fetches) and consumes focus
  const callsBeforeMissing = fetchMock.mock.calls.length;
  await act(async () => {
    root?.render(<ActionItemsPanel focusTodoId={99999} onConsumeFocusTodo={onConsumeFocusTodo} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(callsBeforeMissing + 2);
  expect(onConsumeFocusTodo).toHaveBeenCalledTimes(2);
});
