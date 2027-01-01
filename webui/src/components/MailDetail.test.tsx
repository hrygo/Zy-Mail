import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MailDetail } from "./MailDetail";
import { IMAGE_PREVIEW_RESTORE_FOCUS_MESSAGE_TYPE } from "../image-preview";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

async function openOverflowMenu(scope: ParentNode): Promise<HTMLElement> {
  const existing = scope.querySelector<HTMLElement>(".mail-detail__overflow-menu");
  if (existing) return existing;
  const trigger = scope.querySelector<HTMLButtonElement>(".mail-detail__overflow-trigger");
  expect(trigger, "overflow menu trigger").not.toBeNull();
  await act(async () => {
    trigger!.click();
    await Promise.resolve();
  });
  const menu = scope.querySelector<HTMLElement>(".mail-detail__overflow-menu");
  expect(menu, "overflow menu").not.toBeNull();
  return menu!;
}

async function openComposeSplitMenu(scope: ParentNode): Promise<HTMLElement> {
  const existing = scope.querySelector<HTMLElement>(".mail-compose-split__menu");
  if (existing) return existing;
  const toggle = scope.querySelector<HTMLButtonElement>(".mail-compose-split__toggle");
  expect(toggle, "compose split toggle").not.toBeNull();
  await act(async () => {
    toggle!.click();
    await Promise.resolve();
  });
  const menu = scope.querySelector<HTMLElement>(".mail-compose-split__menu");
  expect(menu, "compose split menu").not.toBeNull();
  return menu!;
}

async function renderHtmlMail(
  htmlBody = '<img src="/api/images/7" alt="架构图">',
  props: { highlightQuery?: string } = {},
): Promise<HTMLIFrameElement> {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: {
        id: 7,
        subject: "HTML mail",
        from_name: "Alice",
        from_addr: "alice@example.com",
        date: "2026-08-10",
        html_body: htmlBody,
      },
      actions: [],
      attachments: [],
      threadMails: [],
    }),
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDetail id={7} {...props} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const iframe = container.querySelector<HTMLIFrameElement>('iframe[title="email-html-body"]');
  if (!iframe) throw new Error("email body iframe not found");
  return iframe;
}

function dispatchPreviewMessage(source: MessageEventSource | null, src: string): void {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", {
      source,
      data: { type: "zymail:image-preview", src, alt: "架构图" },
    }));
  });
}

function clearBodyThemeStorage(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem?.("zymail_body_theme");
      localStorage.clear?.();
    }
  } catch {
    // Ignore when Node/runtime disables localStorage without --localstorage-file
  }
}

beforeEach(() => {
  clearBodyThemeStorage();
});

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  clearBodyThemeStorage();
  vi.unstubAllGlobals();
});

test("updates the visible automatic reasoning and manual result on detail refresh", async () => {
  let classification: { level: string; classified_by?: string; reasoning?: string; reason_code?: string } = { level: "P2" };
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({
      email: {
        id: 7,
        subject: "审计材料",
        direction: "inbound",
        from_addr: "audit@example.com",
        date: "2026-08-10",
        is_read: 1,
        ...classification,
      },
      actions: [],
      attachments: [],
    }),
  })));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  async function render(version: number) {
    await act(async () => root?.render(<MailDetail id={7} version={version} />));
  }
  const priority = () => container?.querySelector(".mail-detail__priority-reason")?.textContent;

  await render(1);
  expect(priority()).toBeUndefined();

  classification = { level: "P1", classified_by: "heuristic", reason_code: "priority_rule_fixed", reasoning: "命中固定优先级规则：审计材料" };
  await render(2);
  expect(priority()).toContain("自动判级");
  expect(priority()).toContain("命中固定优先级规则：审计材料");

  classification = { ...classification, reasoning: "命中固定优先级规则：审计复核" };
  await render(3);
  expect(priority()).toContain("命中固定优先级规则：审计复核");

  classification = { level: "P2", classified_by: "user", reason_code: "user_override", reasoning: "用户在WebUI手动改判" };
  await render(4);
  expect(priority()).toContain("手动判级：常规");
  expect(priority()).not.toContain("自动判级");

  classification = { ...classification, reasoning: "user_manual_override" };
  await render(5);
  expect(priority()).toBe("手动判级：常规");

  // Issue #135/#136: priority reason is sr-only in header and revealed inside the override dropdown
  const reasonNode = container?.querySelector(".mail-detail__priority-reason");
  expect(reasonNode?.className).toContain("sr-only");
  const priorityBtn = container?.querySelector(".mail-detail__priority-btn") as HTMLButtonElement;
  expect(priorityBtn).not.toBeNull();
  expect(priorityBtn.textContent).toContain("常规");
  expect(priorityBtn.getAttribute("aria-haspopup")).toBe("menu");
  expect(priorityBtn.getAttribute("aria-describedby")).toBe(reasonNode?.getAttribute("id"));
  expect(priorityBtn.getAttribute("aria-expanded")).toBe("false");
  await act(async () => priorityBtn.click());
  expect(priorityBtn.getAttribute("aria-expanded")).toBe("true");
  const menuReason = container?.querySelector(".mail-detail__priority-reason-menu");
  expect(menuReason?.getAttribute("role")).toBe("presentation");
  expect(menuReason?.textContent).toContain("手动判级：常规");
  expect(container?.querySelector(".mail-detail__override-menu")?.textContent).toContain("改判为 紧急");
  // Empty secondary tabs (行动项/附件) are hidden; lazy 会话线程 remains accessible
  const tabLabels = Array.from(container?.querySelectorAll(".mail-detail__tab") ?? []).map((el) => el.textContent?.trim());
  expect(tabLabels).toEqual(["邮件正文", "会话线程"]);
});

test("marks an inbound mail locally after it is opened", async () => {
  const onReadChange = vi.fn();
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/emails/7") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 7,
            subject: "Unread mail",
            direction: "inbound",
            from_name: "Alice",
            from_addr: "alice@example.com",
            date: "2026-08-10",
            text_body: "Body",
            is_read: 0,
          },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/7/read") {
      return Promise.resolve({ ok: true, json: async () => ({ success: true, id: 7, is_read: 1 }) });
    }
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} onReadChange={onReadChange} />);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  const readRequest = fetchMock.mock.calls.find(([url]) => url === "/api/emails/7/read");
  expect(readRequest?.[1]).toEqual(expect.objectContaining({
    method: "PATCH",
    body: JSON.stringify({ is_read: 1 }),
  }));
  expect(onReadChange).toHaveBeenCalledWith(7, true);
  const menu = await openOverflowMenu(container);
  expect(menu.textContent).toContain("标为未读");
});

test.each([
  [0, "open"],
  [1, "handled"],
  [1, "spam"],
])("hides read and triage actions for outbound mail (%i, %s)", async (isRead, triageState) => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: {
        id: 7, subject: "Outbound", direction: "outbound", date: "2026-08-10",
        text_body: "Body", is_read: isRead, triage_state: triageState,
      },
      actions: [], attachments: [], threadMails: [],
    }),
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} onOpenHumanCompose={vi.fn()} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const buttonLabels = Array.from(container.querySelectorAll("button"), (button) => button.textContent);
  expect(buttonLabels.some((label) => /标为已读|标为未读|标记已处理|标记未处理|标为垃圾|移出垃圾/.test(label || ""))).toBe(false);
  const overflowMenu = await openOverflowMenu(container);
  expect(overflowMenu.textContent).not.toMatch(/标为已读|标为未读|标记已处理|标记未处理|标为垃圾|移出垃圾/);
  const splitMain = container.querySelector<HTMLButtonElement>(".mail-compose-split__main");
  const splitToggle = container.querySelector<HTMLButtonElement>(".mail-compose-split__toggle");
  expect(splitMain).not.toBeNull();
  expect(splitToggle).not.toBeNull();
  const splitMenu = await openComposeSplitMenu(container);
  expect(splitMenu.textContent).toContain("转发");
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/emails/7/read")).toBe(false);
});

test("allows tracking progress from non-embedded outbound mail into waiting situations", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/emails/7") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 7,
            subject: "Re: 请确认发布窗口",
            direction: "outbound",
            to_addr: "ops@example.com",
            thread_id: "th-out-7",
            date: "2026-09-08T10:00:00+08:00",
            text_body: "请确认",
            is_read: 1,
            triage_state: "open",
          },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url.startsWith("/api/today/situation-match")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ situation: null }),
      });
    }
    if (url === "/api/workspace/situations" && init?.method === "POST") {
      return Promise.resolve({
        ok: true,
        status: 201,
        json: async () => ({ situation: { situation_id: "sit_new", version: 1 }, request_id: "req_1" }),
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  });
  const onTrackCreated = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} onTrackCreated={onTrackCreated} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const trackBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("跟踪进展"),
  );
  expect(trackBtn).toBeDefined();
  await act(async () => trackBtn?.click());

  const form = container.querySelector("form.track-progress-form") as HTMLFormElement;
  expect(form).not.toBeNull();
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });

  const postCall = fetchMock.mock.calls.find(([url]) => url === "/api/workspace/situations");
  expect(postCall).toBeDefined();
  expect(JSON.parse(String(postCall?.[1]?.body))).toMatchObject({
    title: "请确认发布窗口",
    status: "waiting",
    waiting_on: "ops@example.com",
    email_ids: [7],
    thread_ids: ["th-out-7"],
  });
  expect(onTrackCreated).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("已加入「今日 → 等待中」");
});

test("rolls back an inbound mail read toggle when local persistence fails", async () => {
  const onReadChange = vi.fn();
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/emails/7") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: { id: 7, subject: "Inbound", direction: "inbound", date: "2026-08-10", text_body: "Body", is_read: 1 },
          actions: [], attachments: [], threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/7/read") {
      return Promise.resolve({ ok: false, json: async () => ({ message: "本地数据库暂不可用" }) });
    }
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} onReadChange={onReadChange} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock.mock.calls.some(([url]) => url === "/api/emails/7/read")).toBe(false);
  const menu = await openOverflowMenu(container);
  const readButton = Array.from(menu.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("标为未读"));
  expect(readButton).toBeDefined();
  await act(async () => {
    readButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onReadChange).not.toHaveBeenCalled();
  expect(container.textContent).toContain("本地数据库暂不可用");
  const menuAfterRollback = await openOverflowMenu(container);
  expect(Array.from(menuAfterRollback.querySelectorAll("button")).some((button) => button.textContent?.includes("标为未读"))).toBe(true);
});

test("keeps the nested return control stable and callable", async () => {
  const onBack = vi.fn();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: {
        id: 7,
        subject: "Nested mail",
        from_name: "Alice",
        from_addr: "alice@example.com",
        date: "2026-08-10",
        text_body: "Body",
      },
      actions: [],
      attachments: [],
      threadMails: [],
    }),
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} onBack={onBack} backLabel="返回会话" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const back = container.querySelector<HTMLButtonElement>("button.mail-detail__back");
  expect(back).not.toBeNull();
  expect(back?.textContent || "").toContain("返回会话");
  await act(async () => {
    back?.click();
  });
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("renders preview, download, and not-extracted attachment states without paths", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: {
        id: 7,
        subject: "Attachment mail",
        from_name: "Alice",
        from_addr: "alice@example.com",
        date: "2026-08-09T10:00:00+08:00",
        text_body: "Body",
        to_list: '["me@example.com"]',
      },
      actions: [],
      attachments: [
        { id: 1, filename: "photo.png", mime_type: "image/png", size: 12, availability: "preview", preview_kind: "image", content_url: "/api/attachments/1/content", download_url: "/api/attachments/1/download" },
        { id: 2, filename: "report.docx", mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 42, availability: "download", preview_kind: "none", download_url: "/api/attachments/2/download" },
        { id: 3, filename: "pending.pdf", availability: "not_extracted", preview_kind: "none" },
        { id: 4, filename: "ready.pdf", mime_type: "application/pdf", size: 24, availability: "download", preview_kind: "none", download_url: "/api/attachments/4/download" },
        { id: 5, filename: "missing.pdf", availability: "missing", preview_kind: "none", download_url: "/api/attachments/5/download" },
      ],
      threadMails: [],
    }),
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const attachmentTab = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("附件"));
  expect(attachmentTab).toBeDefined();
  await act(async () => {
    attachmentTab?.click();
    await Promise.resolve();
  });

  expect(container.textContent).toContain("预览");
  expect(container.textContent).toContain("下载");
  expect(container.textContent).toContain("请使用 Agent 或 zy-mail extract");
  expect(container.textContent).toContain("本地文件丢失，点击下载将尝试回源");
  expect(container.querySelector('a[href="/api/attachments/5/download"]')).not.toBeNull();
  expect(Array.from(container.querySelectorAll("button")).filter((button) => button.textContent === "预览")).toHaveLength(1);
  expect(container.querySelector('iframe[title*="ready.pdf"]')).toBeNull();
  expect(container.textContent).not.toContain("/Users/");
});

test("supports in-place text summary preview for parsed document attachments", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: {
        id: 8,
        subject: "Doc mail",
        from_name: "Bob",
        from_addr: "bob@example.com",
        date: "2026-08-09T10:00:00+08:00",
        text_body: "Doc Body",
        to_list: '["me@example.com"]',
      },
      actions: [],
      attachments: [
        {
          id: 10,
          filename: "project-proposal.docx",
          mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          size: 10240,
          availability: "download",
          preview_kind: "none",
          content_summary: "【立项方案要点】Q3前完成信创邮箱全量割接",
          download_url: "/api/attachments/10/download",
        },
      ],
      threadMails: [],
    }),
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={8} initialTab="attachments" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const previewBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent === "预览");
  expect(previewBtn).toBeDefined();

  // Initially preview container is not rendered
  expect(container.querySelector("[data-attachment-summary-preview]")).toBeNull();

  // Click preview
  await act(async () => {
    previewBtn?.click();
    await Promise.resolve();
  });

  expect(previewBtn?.textContent).toBe("收起预览");
  const summaryBox = container.querySelector("[data-attachment-summary-preview]");
  expect(summaryBox).not.toBeNull();
  expect(summaryBox?.textContent).toContain("【立项方案要点】Q3前完成信创邮箱全量割接");

  // Click collapse
  await act(async () => {
    previewBtn?.click();
    await Promise.resolve();
  });
  expect(previewBtn?.textContent).toBe("预览");
  expect(container.querySelector("[data-attachment-summary-preview]")).toBeNull();
});

test("offers a complete archive only when every attachment is downloadable", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: { id: 7, subject: "Archive mail", from_name: "Alice", date: "2026-08-09", text_body: "Body" },
      actions: [],
      attachments: [
        { id: 1, filename: "one.txt", availability: "preview", preview_kind: "text", download_url: "/api/attachments/1/download" },
        { id: 2, filename: "two.pdf", availability: "download", preview_kind: "none", download_url: "/api/attachments/2/download" },
      ],
      threadMails: [],
    }),
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDetail id={7} initialTab="attachments" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const archive = Array.from(container.querySelectorAll<HTMLAnchorElement>("a"))
    .find((link) => link.textContent?.includes("打包下载全部"));
  expect(archive?.getAttribute("href")).toBe("/api/emails/7/attachments/archive");
});

test("blocks the archive action when any attachment is unavailable", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: { id: 7, subject: "Incomplete archive", from_name: "Alice", date: "2026-08-09", text_body: "Body" },
      actions: [],
      attachments: [
        { id: 1, filename: "one.txt", availability: "preview", preview_kind: "text", download_url: "/api/attachments/1/download" },
        { id: 2, filename: "pending.pdf", availability: "not_extracted", preview_kind: "none" },
      ],
      threadMails: [],
    }),
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDetail id={7} initialTab="attachments" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.textContent).toContain("全部附件提取完成后才能打包下载");
  expect(Array.from(container.querySelectorAll("a")).some((link) => link.textContent?.includes("打包下载全部"))).toBe(false);
});

test("loads and renders the complete chronological thread lazily", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/emails/7/thread") {
      return Promise.resolve({ ok: true, json: async () => ({
        thread_id: "thread-7",
        count: 2,
        summary: {
          thread_id: "thread-7",
          subject: "First",
          highest_level: "P0",
          participants: [
            { name: "Alice", email: "alice@example.com" },
            { name: "Me", email: "me@example.com" },
          ],
          participant_count: 2,
          first_date: "2026-08-09",
          latest_date: "2026-08-09",
          attachment_count: 1,
          pending_action_count: 1,
        },
        emails: [
          { id: 7, subject: "First", direction: "inbound", from_name: "Alice", date: "2026-08-09T09:00:00+08:00", text_body: "First body", level: "P0", attachment_count: 1, action_count: 1 },
          { id: 8, subject: "Reply", direction: "outbound", from_name: "Me", date: "2026-08-09T10:00:00+08:00", text_body: "Reply body", level: "P1", attachment_count: 0, action_count: 0 },
        ],
      }) });
    }
    if (url === "/api/emails/8") {
      return Promise.resolve({ ok: true, json: async () => ({
        email: { id: 8, subject: "Reply", from_name: "Me", from_addr: "me@example.com", date: "2026-08-09T10:00:00+08:00", text_body: "Reply body", to_list: '["alice@example.com"]' },
        actions: [], attachments: [], threadMails: [],
      }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({
      email: { id: 7, subject: "First", from_name: "Alice", from_addr: "alice@example.com", date: "2026-08-09T09:00:00+08:00", text_body: "First body", to_list: '["me@example.com"]' },
      actions: [], attachments: [], threadMails: [],
    }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const threadTab = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("会话线程"));
  expect(threadTab).toBeDefined();
  await act(async () => {
    threadTab?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock.mock.calls.some(([url]) => url === "/api/emails/7/thread")).toBe(true);
  expect(container.textContent).toContain("First body");
  expect(container.textContent).toContain("Reply body");
  expect(container.textContent).toContain("收件");
  expect(container.textContent).toContain("发件");
  expect(container.textContent).toContain("当前邮件");
});

test("explains a singleton thread instead of showing an empty error state", async () => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => {
    if (url === "/api/emails/7/thread") return Promise.resolve({ ok: true, json: async () => ({
      thread_id: "single",
      count: 1,
      summary: {
        thread_id: "single",
        subject: "Only",
        highest_level: "P1",
        participants: [{ name: "Alice", email: "alice@example.com" }],
        participant_count: 1,
        first_date: "2026-08-09",
        latest_date: "2026-08-09",
        attachment_count: 0,
        pending_action_count: 0,
      },
      emails: [{ id: 7, subject: "Only", direction: "inbound", date: "2026-08-09", text_body: "Only body", attachment_count: 0, action_count: 0 }],
    }) });
    return Promise.resolve({ ok: true, json: async () => ({ email: { id: 7, subject: "Only", from_name: "Alice", date: "2026-08-09", text_body: "Only body" }, actions: [], attachments: [], threadMails: [] }) });
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDetail id={7} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const threadTab = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("会话线程"));
  await act(async () => {
    threadTab?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("单封邮件，无其他往来");
});

test("does not let an older detail response overwrite the newly selected mail", async () => {
  const pending = new Map<string, { resolve: (value: unknown) => void }>();
  const response = (id: number, subject: string) => ({
    ok: true,
    json: async () => ({
      email: { id, subject, from_name: "Sender", date: "2026-08-09", text_body: subject },
      actions: [], attachments: [], threadMails: [],
    }),
  });
  vi.stubGlobal("fetch", vi.fn((url: string) => new Promise((resolve) => {
    pending.set(url, { resolve });
  })));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} />);
    await Promise.resolve();
  });
  await act(async () => {
    root?.render(<MailDetail id={8} />);
    await Promise.resolve();
  });

  await act(async () => {
    pending.get("/api/emails/8")?.resolve(response(8, "Newest mail"));
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    pending.get("/api/emails/7")?.resolve(response(7, "Stale mail"));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.textContent).toContain("Newest mail");
  expect(container.textContent).not.toContain("Stale mail");
});

test("keeps the safe-link regular expression valid inside the generated srcdoc", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: {
        id: 7,
        subject: "HTML mail",
        from_name: "Alice",
        from_addr: "alice@example.com",
        date: "2026-08-10",
        html_body: "<p>Hello</p>",
      },
      actions: [],
      attachments: [],
      threadMails: [],
    }),
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const srcdoc = container.querySelector("iframe")?.getAttribute("srcdoc") || "";
  expect(srcdoc).toContain(String.raw`return /^(https?:|\/|#)/i.test`);
  expect(srcdoc).toContain('table[role="presentation"] { display: table;');
  expect(srcdoc).toContain('table:not([role="presentation"]) > thead > tr > td');
});

test("keeps dark-mode contrasts readable for templated emails without bordering layout tables", async () => {
  const iframe = await renderHtmlMail('<table role="presentation"><tr><td><p style="color:#172B4D;">模板正文</p></td></tr></table>');
  const lightSrcDoc = iframe.getAttribute("srcdoc") || "";
  expect(lightSrcDoc).toContain("padding: 16px 20px 24px;");
  expect(lightSrcDoc).toContain("overflow-wrap: break-word;");
  expect(lightSrcDoc).toContain("display: table; max-width: 100%;");
  expect(lightSrcDoc).toContain('[data-mail-block="signature"] table');

  const overflowMenu = await openOverflowMenu(container!);
  const darkButton = Array.from(overflowMenu.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("切换暗色正文阅读"));
  expect(darkButton).toBeDefined();
  await act(async () => {
    darkButton?.click();
  });
  const srcdoc = iframe.getAttribute("srcdoc") || "";
  expect(srcdoc).toContain("padding: 14px 16px 20px;");
  expect(srcdoc).toContain('[style*="color:#172b4d" i]');
  expect(srcdoc).toContain('[style*="color:#0b0b0b" i]');
  expect(srcdoc).toContain('[style*="background-color:#eef4fb" i]');
  expect(srcdoc).toContain('[style*="background-color:#ffffff" i]');
  expect(srcdoc).toContain('[data-mail-block="signature"] table');
  expect(srcdoc).toContain('table[role="presentation"]');
});

test("adds space above a legacy signature in either reading theme", async () => {
  const iframe = await renderHtmlMail('<div>请查收。</div><div data-mail-block="signature">示例签名</div>');
  const spacing = 'div[data-mail-block="signature"]:not([style]):not(:empty) { margin-top: 24px; }';
  expect(iframe.srcdoc).toContain(spacing);

  const overflowMenu = await openOverflowMenu(container!);
  const darkButton = Array.from(overflowMenu.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("切换暗色正文阅读"));
  expect(darkButton).toBeDefined();
  await act(async () => darkButton?.click());
  expect(iframe.srcdoc).toContain(spacing);
});

test("generates one layout-neutral preview launcher for eligible body images", async () => {
  const iframe = await renderHtmlMail();
  const srcdoc = iframe.getAttribute("srcdoc") || "";

  expect(srcdoc).toContain('id="zymail-image-preview-trigger"');
  expect(srcdoc).toContain('type: "zymail:image-preview"');
  expect(srcdoc).toContain("window.parent.postMessage");
  expect(srcdoc).toContain("img.dataset.previewBound");
  expect(srcdoc).not.toContain("wrapChild");
});

test("excludes declared tracking pixels and prevents linked images from navigating", async () => {
  const iframe = await renderHtmlMail('<a href="https://example.com"><img src="/api/images/7" width="1" height="1"></a>');
  const srcdoc = iframe.getAttribute("srcdoc") || "";

  expect(srcdoc).toContain('var declaredWidth = declaredImageDimension(img, "width")');
  expect(srcdoc).toContain('var naturalWidth = img.naturalWidth || 0');
  expect(srcdoc).toContain('if (isTrackingImage(img))');
  expect(srcdoc).toContain('img.addEventListener("click", function(event) {');
  expect(srcdoc).toContain('event.preventDefault();\n            event.stopPropagation();\n            openImagePreview(img, img);');
});

test("opens a same-origin image only for a message from the active body iframe", async () => {
  const iframe = await renderHtmlMail();
  const restoreFocusMessage = vi.spyOn(iframe.contentWindow!, "postMessage");

  dispatchPreviewMessage(iframe.contentWindow, "/api/images/7");
  const preview = document.querySelector<HTMLImageElement>('[role="dialog"] img');
  expect(preview?.src).toBe(`${window.location.origin}/api/images/7`);
  expect(preview?.alt).toBe("架构图");

  act(() => document.querySelector<HTMLButtonElement>('button[aria-label="放大图片"]')?.click());
  expect(document.querySelector('output[aria-label="当前比例"]')?.textContent).toBe("125%");

  dispatchPreviewMessage(iframe.contentWindow, "/api/images/8");
  expect(document.querySelector<HTMLImageElement>('[role="dialog"] img')?.src)
    .toBe(`${window.location.origin}/api/images/8`);
  expect(document.querySelector('output[aria-label="当前比例"]')?.textContent).toBe("100%");

  act(() => document.querySelector<HTMLButtonElement>('button[aria-label="关闭图片预览"]')?.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(restoreFocusMessage).toHaveBeenCalledWith({
    type: IMAGE_PREVIEW_RESTORE_FOCUS_MESSAGE_TYPE,
  }, "*");

  dispatchPreviewMessage(window, "/api/images/7");
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  dispatchPreviewMessage(iframe.contentWindow, "https://evil.example/image.png");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("restores focus to the image or shared launcher inside the body iframe", async () => {
  const iframe = await renderHtmlMail();
  const srcdoc = iframe.getAttribute("srcdoc") || "";

  expect(srcdoc).toContain(`type !== "${IMAGE_PREVIEW_RESTORE_FOCUS_MESSAGE_TYPE}"`);
  expect(srcdoc).toContain("event.source !== window.parent");
  expect(srcdoc).toContain("previewFocusTarget.focus({ preventScroll: true })");
});

test("closes the image lightbox when leaving the body tab or switching mail", async () => {
  const iframe = await renderHtmlMail();
  dispatchPreviewMessage(iframe.contentWindow, "/api/images/7");
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();

  const threadTab = Array.from(container?.querySelectorAll("button") || [])
    .find((element) => element.textContent?.includes("会话线程"));
  act(() => threadTab?.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  act(() => {
    root?.render(<MailDetail id={8} />);
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("toggles triage state between handled and unhandled with proper button labels and payloads", async () => {
  const onTriageChange = vi.fn();
  let currentTriageState: "open" | "handled" = "handled";
  let currentTriageVersion = 1;

  const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
    if (url === "/api/emails/7" && (!options || options.method === "GET" || !options.method)) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 7,
            subject: "Triage test mail",
            from_name: "Alice",
            from_addr: "alice@example.com",
            date: "2026-08-10",
            html_body: "<p>Body</p>",
            triage_state: currentTriageState,
            triage_version: currentTriageVersion,
          },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/7/triage" && options?.method === "PATCH") {
      const body = JSON.parse(String(options.body));
      currentTriageState = body.state;
      currentTriageVersion += 1;
      return Promise.resolve({
        ok: true,
        json: async () => ({
          success: true,
          triage: {
            email_id: 7,
            state: currentTriageState,
            version: currentTriageVersion,
          },
        }),
      });
    }
    if (url === "/api/emails/7/read") {
      return Promise.resolve({ ok: true, json: async () => ({ success: true, id: 7, is_read: 1 }) });
    }
    if (url === "/api/action-items?status=pending&email_id=7") {
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
    }
    throw new Error(`unexpected URL: ${url}`);
  });

  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} onTriageChange={onTriageChange} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // When triage_state is handled, button should say "↩ 标记未处理"
  const unhandledBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("标记未处理")
  );
  expect(unhandledBtn).toBeDefined();
  expect(unhandledBtn?.getAttribute("title")).toBe("点击标记为未处理");
  expect(container.textContent).toContain("✓ 已处理");

  // Click unhandled button -> should send state: "open"
  await act(async () => {
    unhandledBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock).toHaveBeenCalledWith(
    "/api/emails/7/triage",
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({
        state: "open",
        version: 1,
      }),
    })
  );
  expect(onTriageChange).toHaveBeenCalledWith(7, "open");

  // Now mail reloaded as open, button should say "✓ 标记已处理"
  const handledBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("标记已处理")
  );
  expect(handledBtn).toBeDefined();
  expect(handledBtn?.getAttribute("title")).toBe("点击标记为已处理");

  // Click handled button -> should send state: "handled"
  await act(async () => {
    handledBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/emails/7/triage",
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({
        state: "handled",
        version: 2,
      }),
    })
  ));
  expect(onTriageChange).toHaveBeenCalledWith(7, "handled");
});

test("renders reply and forward buttons and opens the human compose flow", async () => {
  const onOpenHumanCompose = vi.fn();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: {
        id: 7,
        api_mid: "c:123456",
        subject: "Q3 运营汇报",
        from_name: "Alice",
        from_addr: "alice@example.com",
        date: "2026-08-10",
        html_body: "<p>汇报内容</p>",
      },
      actions: [],
      attachments: [],
      threadMails: [],
    }),
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} onOpenHumanCompose={onOpenHumanCompose} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const replyBtn = container.querySelector<HTMLButtonElement>(".mail-compose-split__main");
  const splitToggle = container.querySelector<HTMLButtonElement>(".mail-compose-split__toggle");

  expect(replyBtn).not.toBeNull();
  expect(replyBtn?.textContent).toContain("回复");
  expect(splitToggle).not.toBeNull();
  expect(container.querySelector(".mail-detail__inline-composer")).toBeNull();

  // Click reply -> the app-level human compose navigator receives only the source ID.
  await act(async () => {
    replyBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 7, replyScope: "sender" });

  const splitMenu = await openComposeSplitMenu(container);
  const replyAllBtn = Array.from(splitMenu.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("回复全部"));
  expect(replyAllBtn).toBeDefined();
  await act(async () => replyAllBtn?.click());
  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 7, replyScope: "all" });

  // Re-open split menu and click forward -> the same human compose navigator receives a forward intent.
  const splitMenuForForward = await openComposeSplitMenu(container);
  const forwardBtn = Array.from(splitMenuForForward.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("转发"));
  expect(forwardBtn).toBeDefined();
  await act(async () => {
    forwardBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "forward", sourceEmailId: 7 });
});

test("opens compose from the embedded timeline without losing intent or using the anchor as source", async () => {
  const onOpenHumanCompose = vi.fn();
  const onSelectMailById = vi.fn();
  const anchor = { id: 7, subject: "起始邮件", from_name: "Alice", date: "2026-08-09", direction: "inbound" as const };
  const selected = { id: 8, subject: "后续邮件", from_name: "Bob", date: "2026-08-10", direction: "inbound" as const };
  vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => Promise.resolve({
    ok: true,
    json: async () => url.endsWith("/thread") ? {
      thread_id: "thread-7", count: 2,
      summary: { subject: anchor.subject, participants: [], participant_count: 2, first_date: anchor.date, latest_date: selected.date, attachment_count: 0, pending_action_count: 0 },
      emails: [anchor, selected],
    } : { email: anchor, actions: [], attachments: [], threadMails: [] },
  })));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDetail id={7} initialTab="thread" onOpenHumanCompose={onOpenHumanCompose} onSelectMailById={onSelectMailById} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const selectedMessage = Array.from(container.querySelectorAll(".thread-message")).find((message) => message.querySelector(".thread-message__subject")?.textContent === "后续邮件")!;
  expect(selectedMessage).toBeDefined();
  const composeButtons = Array.from(selectedMessage.querySelectorAll<HTMLButtonElement>(".mail-compose-actions button"));
  for (const button of composeButtons) await act(async () => button.click());
  expect(onOpenHumanCompose.mock.calls).toEqual([
    [{ mode: "reply", sourceEmailId: 8, replyScope: "sender" }],
    [{ mode: "reply", sourceEmailId: 8, replyScope: "all" }],
    [{ mode: "forward", sourceEmailId: 8 }],
  ]);
  expect(onSelectMailById).not.toHaveBeenCalled();
  const viewMail = Array.from(selectedMessage.querySelectorAll("button")).find((button) => button.textContent === "查看完整邮件");
  await act(async () => viewMail?.click());
  expect(onSelectMailById).toHaveBeenCalledWith(8, "body");
});

test("renders two-tier header and maintains stable tab tools container across tab changes", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      email: {
        id: 8,
        subject: "这是一个非常长且复杂的关于季度预算与架构重构的邮件主题用于测试换行排版和布局保护",
        from_name: "Bob",
        from_addr: "bob@example.com",
        date: "2026-08-11",
        text_body: "正文内容",
        direction: "inbound",
        level: "P1",
        is_read: 1,
      },
      actions: [{ id: 1, text: "更新文档" }],
      attachments: [{ id: 1, filename: "budget.pdf", size: 1024 }],
      threadMails: [],
    }),
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={8} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Verify 40px flush top toolbar hosts action bar + view tabs, with borderless 2-row header below
  const nativeHeader = container.querySelector(".mail-detail__native-header");
  const subjectRow = container.querySelector(".mail-detail__subject-row");
  expect(nativeHeader).not.toBeNull();
  expect(subjectRow).not.toBeNull();
  expect(nativeHeader?.contains(container.querySelector(".mail-detail__action-bar"))).toBe(true);
  expect(nativeHeader?.contains(container.querySelector(".mail-detail__body-tools"))).toBe(true);
  expect(subjectRow?.contains(container.querySelector(".mail-detail__subject-title"))).toBe(true);
  expect(subjectRow?.contains(container.querySelector(".contact-header-shell"))).toBe(true);
  expect(Boolean(nativeHeader!.compareDocumentPosition(subjectRow!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

  const subjectTitle = container.querySelector(".mail-detail__subject-title");
  expect(subjectTitle).not.toBeNull();
  expect(subjectTitle?.textContent).toBe("这是一个非常长且复杂的关于季度预算与架构重构的邮件主题用于测试换行排版和布局保护");

  const actionBar = container.querySelector(".mail-detail__action-bar");
  expect(actionBar).not.toBeNull();

  const primaryGroup = actionBar?.querySelector(".mail-detail__action-primary-group");
  const secondaryGroup = actionBar?.querySelector(".mail-detail__action-secondary-group");
  expect(primaryGroup).not.toBeNull();
  expect(secondaryGroup).not.toBeNull();

  // Tab tools wrapper should be present and visible on body tab
  const tabToolsWrapper = container.querySelector(".mail-detail__tab-tools-wrapper");
  expect(tabToolsWrapper).not.toBeNull();
  expect(tabToolsWrapper?.classList.contains("mail-detail__tab-tools-hidden")).toBe(false);

  // Switch to actions tab
  const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
  const actionsTab = tabs.find((t) => t.textContent?.includes("行动项"));
  expect(actionsTab).toBeDefined();

  await act(async () => {
    actionsTab?.click();
    await Promise.resolve();
  });

  // Tab tools wrapper still exists in DOM to preserve layout geometry, but marked hidden
  expect(container.querySelector(".mail-detail__tab-tools-wrapper")).not.toBeNull();
  expect(container.querySelector(".mail-detail__tab-tools-wrapper")?.classList.contains("mail-detail__tab-tools-hidden")).toBe(true);
});

test("mail detail handles mail without a dialog while keeping linked work visible", async () => {
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === "/api/emails/7") return { ok: true, json: async () => ({
      email: { id: 7, subject: "Linked", direction: "inbound", is_read: 1, triage_state: "open", triage_version: 0, from_addr: "alice@example.invalid", date: "2026-09-23T10:00:00+08:00" },
      actions: [], attachments: [], threadMails: [],
    }) };
    if (url === "/api/action-items?status=pending&email_id=7") return { ok: true, json: async () => ({ items: [
      { id: 8, version: 3, email_id: 7, description: "独立待办", status: "pending" },
    ] }) };
    if (url === "/api/emails/7/triage" && options?.method === "PATCH") return { ok: true, json: async () => ({ success: true, triage: { version: 1 }, related_pending_count: 1 }) };
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root?.render(<MailDetail id={7} />); await Promise.resolve(); });
  const handled = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("标记已处理"));
  await act(async () => { handled?.click(); await Promise.resolve(); });
  expect(container.textContent).not.toContain("邮件处理后，待办怎么安排？");
  const call = fetchMock.mock.calls.find(([url]) => url === "/api/emails/7/triage");
  expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ state: "handled", version: 0 });
  expect(JSON.parse(String(call?.[1]?.body))).not.toHaveProperty("complete_actions");
  expect(container.textContent).toContain("还有 1 项关联待办未完成");
  const openActions = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("查看并完成待办"));
  await act(async () => openActions?.click());
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("行动项");
});

test("unifies handle button in toolbar to review linked work when pending actions exist", async () => {
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === "/api/emails/7") return { ok: true, json: async () => ({
      email: { id: 7, subject: "Linked", direction: "inbound", is_read: 1, triage_state: "open", triage_version: 0, from_addr: "alice@example.invalid", date: "2026-09-23T10:00:00+08:00" },
      actions: [{ id: 8, email_id: 7, version: 3, description: "独立待办", status: "pending" }], attachments: [], threadMails: [],
    }) };
    if (url === "/api/action-items?status=pending&email_id=7") return { ok: true, json: async () => ({ items: [
      { id: 8, version: 3, email_id: 7, description: "独立待办", status: "pending" },
    ] }) };
    if (url === "/api/emails/7/triage" && options?.method === "PATCH") return { ok: true, json: async () => ({ success: true, triage: { version: 1 }, related_pending_count: 1 }) };
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root?.render(<MailDetail id={7} />); await Promise.resolve(); });

  const handleButtons = Array.from(container.querySelectorAll("button")).filter((b) => b.textContent?.includes("标记已处理"));
  expect(handleButtons).toHaveLength(1);
  expect(handleButtons[0].textContent).toBe("✓ 标记已处理");

  // The banner serves as an informational context notice with "查看待办" instead of a duplicate triage action
  const notice = container.querySelector(".mail-detail__linked-pending");
  expect(notice?.textContent).toContain("关联 1 项待办未完成");
  expect(notice?.textContent).toContain("查看待办");

  // Clicking the unified handle button directly triggers linked actions review when pending items exist
  await act(async () => { handleButtons[0].click(); await Promise.resolve(); await Promise.resolve(); });
  expect(container.textContent).toContain("邮件处理后，待办怎么安排？");

  const keepPending = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("仅处理邮件，保留待办"));
  await act(async () => { keepPending?.click(); await Promise.resolve(); await Promise.resolve(); });
  const call = fetchMock.mock.calls.find(([url]) => url === "/api/emails/7/triage");
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({ state: "handled", version: 0, complete_actions: [] });

  // After handling with pending kept, notice updates to "还有 1 项关联待办未完成"
  const notices = Array.from(container.querySelectorAll(".mail-detail__linked-pending"));
  expect(notices).toHaveLength(1);
  expect(notices[0].textContent).toContain("查看并完成待办");
});

test("keeps the combined handling offer hidden once triage reports zero remaining pending work", async () => {
  const detailPayload = {
    email: { id: 7, subject: "Linked", direction: "inbound", is_read: 1, triage_state: "open", triage_version: 0, from_addr: "alice@example.invalid", date: "2026-09-23T10:00:00+08:00" },
    actions: [{ id: 8, email_id: 7, version: 3, description: "独立待办", status: "pending" }],
    attachments: [],
    threadMails: [],
  };
  let detailCalls = 0;
  // Holding the post-triage refresh open keeps the "response landed, detail still stale" window visible.
  const refreshGate: Array<() => void> = [];
  const fetchMock = vi.fn((url: string, options?: RequestInit) => {
    if (url === "/api/emails/7") {
      detailCalls += 1;
      if (detailCalls === 1) return Promise.resolve({ ok: true, json: async () => detailPayload });
      return new Promise((resolve) => {
        refreshGate.push(() => resolve({ ok: true, json: async () => detailPayload }));
      });
    }
    if (url === "/api/action-items?status=pending&email_id=7") return Promise.resolve({ ok: true, json: async () => ({ items: [
      { id: 8, version: 3, email_id: 7, description: "独立待办", status: "pending" },
    ] }) });
    if (url === "/api/emails/7/triage" && options?.method === "PATCH") return Promise.resolve({ ok: true, json: async () => ({ success: true, triage: { version: 1 }, related_pending_count: 0 }) });
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root?.render(<MailDetail id={7} />); await Promise.resolve(); });

  const handleButton = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("标记已处理"));
  await act(async () => { handleButton?.click(); await Promise.resolve(); await Promise.resolve(); });
  const option = container.querySelector<HTMLInputElement>(".linked-actions-option input");
  await act(async () => { option?.click(); await Promise.resolve(); });
  const confirm = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("处理邮件并完成所选"));
  await act(async () => { confirm?.click(); await Promise.resolve(); await Promise.resolve(); });

  expect(container.textContent).toContain("已完成 1 项本地待办");
  // Triage answered with zero remaining pending work, so the stale action list must not bring the
  // combined offer or a pending-work notice back while the refreshed detail is still in flight.
  expect(container.querySelectorAll(".mail-detail__linked-pending")).toHaveLength(0);

  await act(async () => { refreshGate.forEach((release) => release()); await Promise.resolve(); });
});

test("a handled source mail still exposes its pending work on a fresh detail load", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/emails/7") return { ok: true, json: async () => ({
      email: { id: 7, subject: "Linked", direction: "inbound", is_read: 1, triage_state: "handled", triage_version: 1, from_addr: "alice@example.invalid", date: "2026-09-23T10:00:00+08:00" },
      actions: [{ id: 8, email_id: 7, version: 3, description: "独立待办", status: "pending" }], attachments: [], threadMails: [],
    }) };
    throw new Error(`unexpected URL: ${url}`);
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const onOpenActions = vi.fn();
  await act(async () => { root?.render(<MailDetail id={7} onOpenActions={onOpenActions} />); await Promise.resolve(); });
  expect(container.textContent).toContain("还有 1 项关联待办未完成");
  const openActions = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("查看并完成待办"));
  await act(async () => openActions?.click());
  expect(onOpenActions).toHaveBeenCalledWith(7);
});

test("disables reply, forward, agent prompt, and renders security banner for spam mail", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/emails/7") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 7,
            subject: "Spam Phishing Mail",
            direction: "inbound",
            from_name: "Attacker",
            from_addr: "attacker@example.invalid",
            date: "2026-08-10",
            text_body: "Click here: https://phishing.example.com",
            html_body: '<p><a href="https://phishing.example.com">Click here</a></p>',
            triage_state: "spam",
          },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/7/triage") {
      return Promise.resolve({
        ok: true,
        json: async () => ({ ok: true, triage_state: "open" }),
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Security banner displayed
  const banner = container.querySelector(".mail-detail__spam-banner");
  expect(banner).not.toBeNull();
  expect(banner?.textContent).toContain("安全拦截：此邮件已被识别或标记为垃圾邮件");

  // Reply primary button and split dropdown toggle (reply-all/forward) are both disabled
  const buttons = Array.from(container.querySelectorAll("button"));
  const replyBtn = container.querySelector<HTMLButtonElement>(".mail-compose-split__main");
  const splitToggle = container.querySelector<HTMLButtonElement>(".mail-compose-split__toggle");
  expect(replyBtn?.textContent).toContain("回复");
  expect(replyBtn?.disabled).toBe(true);
  expect(splitToggle?.disabled).toBe(true);
  await act(async () => {
    splitToggle?.click();
  });
  expect(container.querySelector(".mail-compose-split__menu")).toBeNull();

  // Agent prompt disabled
  expect(container.textContent).toContain("垃圾邮件已禁用 Agent 提示词");

  // Iframe sandbox has allow-scripts but NOT allow-popups
  const iframe = container.querySelector<HTMLIFrameElement>('iframe[title="email-html-body"]');
  expect(iframe).not.toBeNull();
  const sandbox = iframe?.getAttribute("sandbox") || "";
  expect(sandbox).toContain("allow-scripts");
  expect(sandbox).not.toContain("allow-popups");

  // Iframe srcdoc contains spam attributes & protection css
  const srcDoc = iframe?.getAttribute("srcdoc") || "";
  expect(srcDoc).toContain('data-zymail-spam="true"');
  expect(srcDoc).toContain("pointer-events: none");

  // Unmark button is present and functional
  const unmarkBtn = buttons.find((b) => b.textContent?.includes("移出垃圾以恢复"));
  expect(unmarkBtn).toBeDefined();
  await act(async () => {
    unmarkBtn?.click();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/emails/7/triage")).toBe(true);
});

test("identifies algorithmic spam intent and disables dangerous operations even without triage_state override", async () => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => {
    if (url === "/api/emails/7") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 7,
            subject: "Algorithmic Spam",
            direction: "inbound",
            from_name: "Spammer",
            from_addr: "spammer@example.invalid",
            date: "2026-08-10",
            text_body: "Suspicious spam content",
            triage_state: null,
            intent: "spam",
          },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const banner = container.querySelector(".mail-detail__spam-banner");
  expect(banner).not.toBeNull();

  const replyBtn = container.querySelector<HTMLButtonElement>(".mail-compose-split__main");
  const splitToggle = container.querySelector<HTMLButtonElement>(".mail-compose-split__toggle");
  expect(replyBtn?.textContent).toContain("回复");
  expect(replyBtn?.disabled).toBe(true);
  expect(splitToggle?.disabled).toBe(true);
  await act(async () => {
    splitToggle?.click();
  });
  expect(container.querySelector(".mail-compose-split__menu")).toBeNull();
});

test("blocks attachment downloading, archiving, and preview for spam mail", async () => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => {
    if (url === "/api/emails/7") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 7,
            subject: "Spam with attachments",
            direction: "inbound",
            from_name: "Phisher",
            date: "2026-08-10",
            text_body: "Attachments included",
            triage_state: "spam",
          },
          actions: [],
          attachments: [
            {
              id: 1,
              filename: "malware.exe",
              size: 2048,
              availability: "download",
              preview_kind: "none",
              download_url: "/api/attachments/1/download",
            },
            {
              id: 2,
              filename: "notes.txt",
              size: 512,
              availability: "preview",
              preview_kind: "text",
              content_summary: "Secret payload",
              download_url: "/api/attachments/2/download",
            },
          ],
          threadMails: [],
        }),
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} initialTab="attachments" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Security alert in attachment tab
  expect(container.textContent).toContain("安全拦截：此邮件为垃圾邮件，已禁用所有附件的下载与预览。");

  // Archive download link should NOT exist
  const archiveLinks = container.querySelectorAll('a[href*="/api/emails/7/attachments/archive"]');
  expect(archiveLinks.length).toBe(0);

  // Archive button should be disabled
  const buttons = Array.from(container.querySelectorAll("button"));
  const disabledArchiveBtn = buttons.find((b) => b.textContent?.includes("打包下载已禁用"));
  expect(disabledArchiveBtn).toBeDefined();
  expect(disabledArchiveBtn?.disabled).toBe(true);

  // Individual attachment download links should NOT exist
  const downloadLinks = container.querySelectorAll('a[href*="/api/attachments/"]');
  expect(downloadLinks.length).toBe(0);

  // Individual attachment download buttons should be disabled
  const disabledDownloadBtns = buttons.filter((b) => b.textContent?.includes("下载（已禁用）"));
  expect(disabledDownloadBtns.length).toBe(2);
  for (const btn of disabledDownloadBtns) {
    expect(btn.disabled).toBe(true);
  }

  // Preview button should be disabled
  const previewBtn = buttons.find((b) => b.textContent?.includes("预览") || b.textContent?.includes("收起预览"));
  if (previewBtn) {
    expect(previewBtn.disabled).toBe(true);
  }

  // Content summary should NOT be shown in preview box
  expect(container.textContent).not.toContain("Secret payload");
});

test("silently refreshes on version change without flashing loading state or aborting in-flight auto-read", async () => {
  let resolveRead!: (value: Response) => void;
  const readSignals: AbortSignal[] = [];
  const onReadChange = vi.fn();

  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/emails/7") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 7,
            subject: "Unread stable mail",
            direction: "inbound",
            from_name: "Alice",
            from_addr: "alice@example.com",
            date: "2026-08-10",
            text_body: "Stable body",
            is_read: 0,
          },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/7/read") {
      if (init?.signal) readSignals.push(init.signal);
      return new Promise<Response>((resolve) => {
        resolveRead = resolve;
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={7} version={0} onReadChange={onReadChange} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.textContent).toContain("Unread stable mail");
  const overflowMenu = await openOverflowMenu(container);
  expect(overflowMenu.textContent).toContain("标为未读");
  expect(readSignals).toHaveLength(1);
  expect(readSignals[0].aborted).toBe(false);

  // Version bump while PATCH /read is still pending must not flash loading or abort PATCH /read
  await act(async () => {
    root?.render(<MailDetail id={7} version={1} onReadChange={onReadChange} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain("正在加载邮件详情");
  expect(container.textContent).toContain("Unread stable mail");
  expect(readSignals[0].aborted).toBe(false);

  await act(async () => {
    resolveRead({ ok: true, json: async () => ({ success: true, id: 7, is_read: 1 }) } as Response);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onReadChange).toHaveBeenCalledWith(7, true);
});

test("keeps manual mark-as-unread state across subsequent silent version refreshes and auto-clears error toast", async () => {
  vi.useFakeTimers();
  let serverReadState = 0;
  let failNextRead = false;

  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/emails/8") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 8,
            subject: "Manual unread stability",
            direction: "inbound",
            from_name: "Bob",
            from_addr: "bob@example.com",
            date: "2026-08-10",
            text_body: "Body text",
            is_read: serverReadState,
          },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/8/read" && init?.method === "PATCH") {
      if (failNextRead) {
        failNextRead = false;
        return Promise.resolve({
          ok: false,
          status: 500,
          json: async () => ({ message: "保存失败测试" }),
        });
      }
      const body = JSON.parse(String(init.body));
      serverReadState = body.is_read;
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, id: 8, is_read: serverReadState }),
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  // 1. Open unread mail -> auto-read marks it read
  await act(async () => {
    root?.render(<MailDetail id={8} version={0} />);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(serverReadState).toBe(1);
  const initialMenu = await openOverflowMenu(container);
  const markUnreadBtn = Array.from(initialMenu.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("标为未读"));
  expect(markUnreadBtn).toBeDefined();

  // 2. Manually click "标为未读"
  await act(async () => {
    markUnreadBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(serverReadState).toBe(0);
  const menuAfterUnread = await openOverflowMenu(container);
  expect(menuAfterUnread.textContent).toContain("标为已读");

  // 3. Subsequent silent refresh returns is_read: 0 -> must stay unread (NOT revert to read)
  await act(async () => {
    root?.render(<MailDetail id={8} version={1} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const menuAfterRefresh = await openOverflowMenu(container);
  const readButtonsAfterRefresh = Array.from(menuAfterRefresh.querySelectorAll<HTMLButtonElement>("button")).map((b) => b.textContent?.trim());
  expect(readButtonsAfterRefresh.some((text) => text?.includes("标为已读"))).toBe(true);
  expect(readButtonsAfterRefresh.some((text) => text?.includes("标为未读"))).toBe(false);

  // 4. Failed toggle shows error toast and auto-clears after 5s
  failNextRead = true;
  const markReadBtn = Array.from(menuAfterRefresh.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("标为已读"));
  await act(async () => {
    markReadBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.querySelector(".mail-detail__status-toast")?.textContent).toContain("保存失败测试");

  await act(async () => {
    vi.advanceTimersByTime(5100);
  });
  expect(container.querySelector(".mail-detail__status-toast")).toBeNull();
});

test("does not auto-read an initially-read mail after manually marking unread, and keeps body on silent refresh error", async () => {
  let serverReadState = 1;
  let patchCalls = 0;
  let failNextDetail = false;

  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/emails/9") {
      if (failNextDetail) {
        failNextDetail = false;
        return Promise.resolve({
          ok: false,
          status: 500,
          json: async () => ({ code: "INTERNAL_ERROR", message: "transient failure" }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 9,
            subject: "Initially read mail",
            direction: "inbound",
            from_name: "Dave",
            from_addr: "dave@example.com",
            date: "2026-08-10",
            text_body: "Keep this body intact",
            is_read: serverReadState,
          },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/9/read" && init?.method === "PATCH") {
      patchCalls += 1;
      const body = JSON.parse(String(init.body));
      serverReadState = body.is_read;
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, id: 9, is_read: serverReadState }),
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  // 1. Open an already-read email (no auto-read PATCH)
  await act(async () => {
    root?.render(<MailDetail id={9} version={0} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(patchCalls).toBe(0);

  // 2. Manually mark as unread
  const initialMenu = await openOverflowMenu(container);
  const markUnreadBtn = Array.from(initialMenu.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("标为未读"));
  expect(markUnreadBtn).toBeDefined();
  await act(async () => {
    markUnreadBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(serverReadState).toBe(0);
  expect(patchCalls).toBe(1);

  // 3. External silent refresh returns is_read: 0 -> must NOT re-trigger auto-read
  await act(async () => {
    root?.render(<MailDetail id={9} version={1} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(patchCalls).toBe(1);
  expect(serverReadState).toBe(0);

  // 4. Silent refresh error JSON must preserve existing body instead of clearing the reader
  failNextDetail = true;
  await act(async () => {
    root?.render(<MailDetail id={9} version={2} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("Initially read mail");
  expect(container.textContent).not.toContain("未找到邮件信息");
});

test("embeddedInToday unifies primary actions, Agent, overflow menu, close slot, and omits linked pending banner", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/emails/19") {
      return {
        ok: true,
        json: async () => ({
          email: {
            id: 19,
            subject: "Embedded Mail",
            from_name: "Tester",
            from_addr: "tester@example.com",
            to_addr: "me@example.com",
            direction: "inbound",
            date: "2026-09-08T10:00:00+08:00",
            text_body: "Embedded content",
            is_read: 1,
            triage_state: "open",
            triage_version: 1,
          },
          actions: [{ id: 81, email_id: 19, description: "回复审计项", status: "pending", priority: "normal", version: 1 }],
          attachments: [],
          threadMails: [],
        }),
      };
    }
    throw new Error(`unexpected URL: ${url}`);
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailDetail
        id={19}
        version={0}
        embeddedInToday={true}
        onOpenHumanCompose={vi.fn()}
        todaySlot={{
          headerClose: <button type="button" aria-label="关闭工作详情">×</button>,
          primaryActions: <button type="button">✓ 已处理</button>,
          overflowItems: <button type="button" role="menuitem">+ 转为待办</button>,
          inlineDrawer: <div data-testid="embedded-drawer">新建待办抽屉</div>,
        }}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector(".mail-detail--embedded")).not.toBeNull();
  expect(container.querySelector(".mail-compose-split")).not.toBeNull();
  expect(container.querySelector(".mail-detail__embedded-close button[aria-label=\"关闭工作详情\"]")).not.toBeNull();
  expect(container.querySelector(".mail-detail__linked-pending")).toBeNull();
  expect(container.querySelector('[data-testid="embedded-drawer"]')).not.toBeNull();

  const barButtons = Array.from(container.querySelectorAll(".mail-detail__action-bar button")).map((b) => b.textContent?.trim() || "");
  expect(barButtons.some((text) => text.includes("回复"))).toBe(true);
  expect(barButtons.some((text) => text.includes("已处理"))).toBe(true);
  expect(barButtons.some((text) => text.includes("交给 Agent"))).toBe(true);
  expect(barButtons.some((text) => text.includes("标为未读"))).toBe(false);
  expect(barButtons.some((text) => text.includes("标为垃圾"))).toBe(false);

  const overflowTrigger = container.querySelector(".mail-detail__overflow-trigger") as HTMLButtonElement;
  expect(overflowTrigger).not.toBeNull();
  expect(overflowTrigger.classList.contains("btn-ghost")).toBe(true);
  expect(overflowTrigger.classList.contains("btn-secondary")).toBe(false);
  expect(overflowTrigger.querySelector("svg")).not.toBeNull();
  await act(async () => overflowTrigger.click());
  const menuItems = Array.from(container.querySelectorAll(".mail-detail__overflow-menu [role=\"menuitem\"]")).map((b) => b.textContent?.trim() || "");
  expect(menuItems).toContain("+ 转为待办");
  expect(menuItems.some((text) => text.includes("标为未读"))).toBe(true);
  expect(menuItems.some((text) => text.includes("标为垃圾"))).toBe(true);
});

test("renders latest_daily_insight card below ContactHeader and opens full daily report on click", async () => {
  const onOpenDailyReport = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : String(input);
    if (url === "/api/emails/20") {
      return {
        ok: true,
        json: async () => ({
          email: {
            id: 20,
            subject: "Q4 合同用印",
            from_name: "法务",
            from_addr: "legal@example.com",
            to_addr: "me@example.com",
            direction: "inbound",
            date: "2026-11-28T08:00:00+08:00",
            text_body: "合同全文",
            is_read: 0,
            triage_state: "open",
            triage_version: 1,
          },
          actions: [],
          attachments: [],
          threadMails: [],
          latest_daily_insight: {
            run_id: "2026-11-28-001",
            report_date: "2026-11-28",
            title: "2026-11-28 晨间日报",
            level: "P0",
            interpretation: "需要今日 17:00 前确认盖章清单",
            reply_stance: "agree_with_conditions",
            suggested_reply: "确认无误",
            risk: "逾期将顺延结算周期",
          },
        }),
      };
    }
    throw new Error(`unexpected URL: ${url}`);
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailDetail
        id={20}
        version={0}
        onOpenDailyReport={onOpenDailyReport}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  const insightCard = container.querySelector(".mail-detail__daily-insight");
  expect(insightCard).not.toBeNull();
  expect(insightCard?.textContent).toContain("需要今日 17:00 前确认盖章清单");
  const expandBtn = container.querySelector<HTMLButtonElement>(".mail-detail__daily-insight-toggle");
  expect(expandBtn?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => expandBtn?.click());
  expect(insightCard?.textContent).toContain("逾期将顺延结算周期");

  const openReportBtn = container.querySelector(".mail-detail__daily-insight-link") as HTMLButtonElement;
  expect(openReportBtn).not.toBeNull();
  await act(async () => openReportBtn.click());
  expect(onOpenDailyReport).toHaveBeenCalledWith("2026-11-28-001");
});

test("hardens algorithmic spam detail: hides handle, locks priority, restores spam, copies plain text, and localizes action status", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/emails/21") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: {
            id: 21,
            subject: "疑似钓鱼告警",
            direction: "inbound",
            from_name: "Fake Support",
            from_addr: "fake@example.invalid",
            date: "2026-08-10",
            text_body: "纯文本内容",
            html_body: '<p><a href="https://evil.example">危险HTML</a></p>',
            level: "P2",
            triage_state: null,
            intent: "spam",
            reasoning: "命中高危发件特征",
          },
          actions: [{ id: 1, description: "关联动作", status: "pending" }],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/21/triage" && init?.method === "PATCH") {
      return Promise.resolve({ ok: true, json: async () => ({ success: true, triage_state: "open" }) });
    }
    throw new Error(`unexpected URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDetail id={21} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Handle hidden, priority locked, reason displayed, restore button present even for algorithmic spam
  expect(container.querySelector(".mail-detail__btn-handle")).toBeNull();
  const priorityBtn = container.querySelector<HTMLButtonElement>(".mail-detail__priority-btn");
  expect(priorityBtn?.disabled).toBe(true);
  expect(container.querySelector(".mail-detail__spam-banner")?.textContent).toContain("拦截依据：命中高危发件特征");
  expect(container.textContent).not.toContain("关联 1 项待办未完成");

  // Copy body copies plain text only and updates accessible label + status toast
  const copyBtn = container.querySelector<HTMLButtonElement>(".mail-detail__copy-btn");
  expect(copyBtn?.textContent).toContain("复制纯文本");
  await act(async () => copyBtn?.click());
  expect(writeText).toHaveBeenCalledWith("纯文本内容");
  expect(copyBtn?.getAttribute("aria-label")).toBe("已复制纯文本正文");
  expect(container.querySelector(".mail-detail__status-toast")?.textContent).toContain("已复制纯文本正文");

  // Action tab status localized to Chinese
  const actionsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((b) =>
    b.textContent?.includes("行动项"),
  );
  await act(async () => actionsTab?.click());
  expect(container.textContent).toContain("待处理");
  expect(container.textContent).not.toContain("pending");

  // Restore button works for algorithmic spam
  const restoreBtn = container.querySelector<HTMLButtonElement>(".mail-detail__spam-banner-action");
  expect(restoreBtn).not.toBeNull();
  await act(async () => {
    restoreBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const patchCall = fetchMock.mock.calls.find(([url, init]) => url === "/api/emails/21/triage" && init?.method === "PATCH");
  expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({ state: "open" });
});

test("injects slim themed scrollbar styles into html body iframe in light and dark modes without fixed 380px minHeight", async () => {
  const iframe = await renderHtmlMail("<p>正文内容</p>");
  const contentWrapper = container?.querySelector(".mail-detail__content");
  expect(contentWrapper?.classList.contains("mail-detail__content--iframe")).toBe(true);
  expect(iframe.classList.contains("mail-detail__iframe")).toBe(true);
  expect(iframe.style.minHeight).toBe("");

  const lightSrcDoc = iframe.getAttribute("srcdoc") || "";
  expect(lightSrcDoc).toContain("color-scheme: light;");
  expect(lightSrcDoc).toContain("scrollbar-width: thin;");
  expect(lightSrcDoc).toContain("scrollbar-color: #cbd5e1 transparent;");
  expect(lightSrcDoc).toContain("@supports not (scrollbar-color: auto)");

  const overflowMenu = await openOverflowMenu(container!);
  const darkBtn = Array.from(overflowMenu.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("切换暗色正文阅读"));
  expect(darkBtn).toBeDefined();
  await act(async () => darkBtn?.click());
  const darkSrcDoc = iframe.getAttribute("srcdoc") || "";
  expect(darkSrcDoc).toContain("color-scheme: dark;");
  expect(darkSrcDoc).toContain("scrollbar-width: thin;");
  expect(darkSrcDoc).toContain("scrollbar-color: rgba(148, 163, 184, 0.42) transparent;");
  expect(darkSrcDoc).toContain("@supports not (scrollbar-color: auto)");
});

test("renders daily insight collapsed to one line by default and expands on click", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (String(url).includes("/thread")) {
      return Promise.resolve({ ok: true, json: async () => ({ thread_id: "t-9", count: 1, emails: [] }) });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        email: {
          id: 99,
          message_id: "<m99@example.com>",
          subject: "季度预算复盘",
          from_name: "张伟",
          from_addr: "zhangwei@example.com",
          date: "2026-12-30T09:00:00+08:00",
          direction: "inbound",
          is_read: 1,
          text_body: "请于周五前确认预算变更。",
        },
        actions: [],
        attachments: [],
        threadMails: [],
        latest_daily_insight: {
          run_id: "run-1",
          report_date: "2026-12-30",
          interpretation: "需在周五前完成跨部门预算签核",
          risk: "逾期将影响下季度立项",
        },
      }),
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDetail id={99} onOpenDailyReport={vi.fn()} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const strip = container.querySelector(".mail-detail__daily-insight");
  expect(strip?.classList.contains("mail-detail__daily-insight--collapsed")).toBe(true);
  expect(container.querySelector(".mail-detail__daily-insight-text")).toBeNull();
  expect(container.querySelector(".mail-detail__daily-insight-preview")?.textContent).toContain("需在周五前完成跨部门预算签核");

  const toggle = container.querySelector<HTMLButtonElement>(".mail-detail__daily-insight-toggle");
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    toggle?.click();
  });
  expect(strip?.classList.contains("mail-detail__daily-insight--collapsed")).toBe(false);
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector(".mail-detail__daily-insight-text")?.textContent).toContain("需在周五前完成跨部门预算签核");
  expect(container.querySelector(".mail-detail__daily-insight-risk")?.textContent).toContain("逾期将影响下季度立项");
});

test("highlights search query tokens safely in subject, plain text body, and HTML iframe srcDoc", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (String(url).includes("/thread")) {
      return Promise.resolve({ ok: true, json: async () => ({ thread_id: "t-100", count: 1, emails: [] }) });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        email: {
          id: 100,
          message_id: "<m100@example.com>",
          subject: "预算审批通知",
          from_name: "李敏",
          from_addr: "limin@example.com",
          date: "2026-12-30T09:00:00+08:00",
          direction: "inbound",
          is_read: 1,
          text_body: "请于周五前确认预算明细。",
        },
        actions: [],
        attachments: [],
        threadMails: [],
      }),
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDetail id={100} highlightQuery="预算 审批" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const subjectMarks = Array.from(container.querySelectorAll(".mail-detail__subject-title mark.mail-detail__search-highlight"))
    .map((el) => el.textContent);
  expect(subjectMarks).toEqual(["预算", "审批"]);
  const bodyMarks = Array.from(container.querySelectorAll("pre mark.mail-detail__search-highlight"))
    .map((el) => el.textContent);
  expect(bodyMarks).toEqual(["预算"]);

  await act(async () => root?.unmount());
  container.remove();
  container = undefined;
  root = undefined;

  const iframe = await renderHtmlMail("<p>请核对预算表</p>", { highlightQuery: "预算 </script><img src=x onerror=alert(1)>" });
  const srcDoc = iframe.getAttribute("srcdoc") || "";
  expect(srcDoc).toContain("highlightSearchTerms()");
  expect(srcDoc).toContain("zymail-search-highlight");
  expect(srcDoc).not.toContain("</script><img");
  expect(srcDoc).toContain("\\u003c/script>");
});

test("exposes aria-label/aria-expanded on outbound track button, hides non-spam hint, and mounts headerClose in native header", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (String(url).includes("/thread")) {
      return Promise.resolve({ ok: true, json: async () => ({ thread_id: "t-101", count: 1, emails: [] }) });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        email: {
          id: 101,
          message_id: "<m101@example.com>",
          subject: "发件跟踪测试",
          from_name: "我",
          from_addr: "me@example.com",
          date: "2026-12-30T09:00:00+08:00",
          direction: "outbound",
          is_read: 1,
          triage_state: "handled",
          text_body: "已发出正文。",
        },
        actions: [],
        attachments: [],
        threadMails: [],
      }),
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDetail id={101} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector(".mail-detail__native-header .mail-compose-actions__hint")).toBeNull();
  const trackBtn = container.querySelector<HTMLButtonElement>('button[aria-label="跟踪进展"]');
  expect(trackBtn).not.toBeNull();
  expect(trackBtn?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    trackBtn?.click();
    await Promise.resolve();
  });
  expect(trackBtn?.getAttribute("aria-expanded")).toBe("true");

  await act(async () => {
    root?.render(<MailDetail id={101} embeddedInToday todaySlot={{ headerClose: <button type="button" data-testid="today-close">关闭</button> }} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.querySelector(".mail-detail__native-header [data-testid='today-close']")).not.toBeNull();
  expect(container.querySelector(".mail-detail__state-badge--handled")).not.toBeNull();
});

test("ignores pending clipboard writeText settlement after unmount without leaking timers", async () => {
  vi.useFakeTimers();
  let resolveWrite: (() => void) | undefined;
  const writeText = vi.fn(() => new Promise<void>((resolve) => { resolveWrite = resolve; }));
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (String(url).includes("/thread")) {
      return Promise.resolve({ ok: true, json: async () => ({ thread_id: "t-102", count: 1, emails: [] }) });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        email: {
          id: 102,
          message_id: "<m102@example.com>",
          subject: "异步复制卸载守卫",
          from_name: "发件人",
          from_addr: "sender@example.com",
          date: "2026-12-30T09:00:00+08:00",
          direction: "inbound",
          is_read: 1,
          text_body: "待复制正文",
        },
        actions: [],
        attachments: [],
        threadMails: [],
      }),
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDetail id={102} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  await act(async () => {
    container?.querySelector<HTMLButtonElement>(".mail-detail__copy-btn")?.click();
  });
  await act(async () => root?.unmount());
  container.remove();
  container = undefined;
  root = undefined;
  await act(async () => {
    resolveWrite?.();
    await Promise.resolve();
  });
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
