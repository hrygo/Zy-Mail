import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ThreadDetail } from "./ThreadDetail";

const summary = {
  thread_id: "thread-budget",
  subject: "预算评审与调整方案",
  highest_level: "P1" as const,
  participants: [{ name: "Alice", email: "alice@example.com" }],
  participant_count: 1,
  first_date: "2026-08-09",
  latest_date: "2026-08-09",
  attachment_count: 2,
  pending_action_count: 1,
};

const threadResponse = {
  thread_id: "thread-budget",
  count: 1,
  summary,
  emails: [{
    id: 812,
    subject: summary.subject,
    direction: "inbound" as const,
    from_name: "Alice",
    from_addr: "alice@example.com",
    to_addr: "me@example.com",
    date: "2026-08-09T09:00:00+08:00",
    text_body: "Thread body",
    level: "P1",
    attachment_count: 2,
    action_count: 1,
  }],
};

const mailResponse = {
  email: {
    id: 812,
    message_id: "<mail-812@example.com>",
    subject: summary.subject,
    from_name: "Alice",
    from_addr: "alice@example.com",
    to_addr: "me@example.com",
    date: "2026-08-09T09:00:00+08:00",
    text_body: "Thread body",
  },
  actions: [],
  attachments: [
    { id: 1, filename: "预算.pdf", availability: "download", preview_kind: "none", download_url: "/api/attachments/1/download" },
    { id: 2, filename: "调整.xlsx", availability: "not_extracted", preview_kind: "none" },
  ],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function response(body: unknown, ok = true, message?: string): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => (message ? { message } : body),
  } as Response;
}

async function renderThread(
  fetchMock: ReturnType<typeof vi.fn>,
  props: Partial<React.ComponentProps<typeof ThreadDetail>> = {},
) {
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<ThreadDetail anchorEmailId={812} {...props} />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

test("loads the summary, offers full-session analysis, and focuses the anchor", async () => {
  const scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: scrollIntoView });
  const fetchMock = vi.fn().mockImplementation((url: string) => (
    url.endsWith("/thread") ? Promise.resolve(response(threadResponse)) : Promise.resolve(response(mailResponse))
  ));

  await renderThread(fetchMock);

  expect(container.textContent).toContain("预算评审与调整方案");
  expect(container.textContent).toContain("Alice");
  expect(container.textContent).toContain("交给 Agent");
  expect(container.textContent).toContain("Thread body");
  expect(scrollIntoView).toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledWith("/api/emails/812/thread", expect.any(Object));
});

test("marks every unread inbound message locally when a conversation opens", async () => {
  const unreadThread = {
    ...threadResponse,
    count: 2,
    emails: [
      { ...threadResponse.emails[0], id: 812, is_read: 0 },
      { ...threadResponse.emails[0], id: 813, is_read: 0, subject: "Follow-up" },
    ],
  };
  const onReadChange = vi.fn();
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/thread")) return Promise.resolve(response(unreadThread));
    if (url === "/api/emails/read") {
      return Promise.resolve(response({ success: true, ids: [812, 813], is_read: 1, count: 2 }));
    }
    return Promise.resolve(response(mailResponse));
  });

  await renderThread(fetchMock, { onReadChanges: onReadChange });

  const readRequest = fetchMock.mock.calls.find(([url]) => url === "/api/emails/read");
  expect(readRequest?.[1]).toEqual(expect.objectContaining({
    method: "PATCH",
    body: JSON.stringify({ email_ids: [812, 813], is_read: 1 }),
  }));
  expect(onReadChange).toHaveBeenCalledWith([
    { emailId: 812, isRead: true },
    { emailId: 813, isRead: true },
  ]);
});

test("rolls back a failed conversation read and exposes a retry", async () => {
  const unreadThread = {
    ...threadResponse,
    count: 2,
    emails: [
      { ...threadResponse.emails[0], id: 812, is_read: 0 },
      { ...threadResponse.emails[0], id: 813, is_read: 0, subject: "Follow-up" },
    ],
  };
  let readAttempts = 0;
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/thread")) return Promise.resolve(response(unreadThread));
    if (url === "/api/emails/read") {
      readAttempts += 1;
      return Promise.resolve(readAttempts === 1
        ? response({ message: "本地数据库暂不可用" }, false, "本地数据库暂不可用")
        : response({ success: true, ids: [812, 813], is_read: 1, count: 2 }));
    }
    return Promise.resolve(response(mailResponse));
  });

  await renderThread(fetchMock);
  expect(container.textContent).toContain("本地数据库暂不可用");
  expect(container.textContent).toContain("未读");

  const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("重试保存已读状态"));
  expect(retry).toBeDefined();
  await act(async () => {
    retry?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(readAttempts).toBe(2);
  expect(container.textContent).not.toContain("本地数据库暂不可用");
  expect(container.textContent).not.toContain("未读");
});

test("shows the server error and retries the thread request", async () => {
  const onBackToList = vi.fn();
  let threadCalls = 0;
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/thread")) {
      threadCalls += 1;
      return Promise.resolve(threadCalls === 1
        ? response(null, false, "线程服务暂时不可用")
        : response(threadResponse));
    }
    return Promise.resolve(response(mailResponse));
  });

  await renderThread(fetchMock, { onBackToList });
  expect(container.textContent).toContain("线程服务暂时不可用");
  const back = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("返回会话列表"));
  expect(back).toBeDefined();
  await act(async () => {
    back?.click();
  });
  expect(onBackToList).toHaveBeenCalledTimes(1);
  const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("重新加载线程"));
  expect(retry).toBeDefined();
  await act(async () => {
    retry?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(threadCalls).toBe(2);
  expect(container.textContent).toContain("Thread body");
});

test("offers the narrow return action while the thread is loading", async () => {
  const onBackToList = vi.fn();
  const fetchMock = vi.fn().mockImplementation(() => new Promise(() => {}));

  await renderThread(fetchMock, { onBackToList });

  expect(container.textContent).toContain("正在加载会话线程");
  const back = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("返回会话列表"));
  expect(back).toBeDefined();
  await act(async () => {
    back?.click();
  });
  expect(onBackToList).toHaveBeenCalledTimes(1);
});

test("offers the narrow return action when no thread data is returned", async () => {
  const onBackToList = vi.fn();
  const fetchMock = vi.fn().mockResolvedValue(response(null));

  await renderThread(fetchMock, { onBackToList });

  expect(container.textContent).toContain("未找到会话线程");
  const back = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("返回会话列表"));
  expect(back).toBeDefined();
  await act(async () => {
    back?.click();
  });
  expect(onBackToList).toHaveBeenCalledTimes(1);
});

test("uses the Chinese thread fallback for a non-JSON error response", async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: false,
    status: 503,
    json: async () => { throw new SyntaxError("Unexpected token < in JSON"); },
  });

  await renderThread(fetchMock);

  expect(container.textContent).toContain("无法加载会话线程");
  expect(container.textContent).not.toContain("Unexpected token");
});

test("explains a singleton thread and still offers the complete mail", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => (
    url.endsWith("/thread") ? Promise.resolve(response(threadResponse)) : Promise.resolve(response(mailResponse))
  ));

  await renderThread(fetchMock);
  expect(container.textContent).toContain("当前仅有一封邮件");
  expect(container.textContent).toContain("查看完整邮件");
});

test("opens a nested mail view and restores the mounted timeline without refetching", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => (
    url.endsWith("/thread") ? Promise.resolve(response(threadResponse)) : Promise.resolve(response(mailResponse))
  ));

  await renderThread(fetchMock);
  const timeline = container.querySelector<HTMLDivElement>(".thread-detail__timeline");
  const anchorHeader = container.querySelector<HTMLButtonElement>("button[aria-controls='thread-message-body-812']");
  expect(timeline).toBeDefined();
  expect(anchorHeader).toBeDefined();
  expect(anchorHeader?.getAttribute("aria-expanded")).toBe("true");
  if (timeline) timeline.scrollTop = 137;
  const attachment = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("附件 2"));
  expect(attachment).toBeDefined();
  await act(async () => {
    attachment?.focus();
    attachment?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  if (timeline) timeline.scrollTop = 0;
  expect(container.textContent).toContain("附件 (2)");
  expect(container.textContent).toContain("调整.xlsx");
  expect(container.querySelector(".thread-detail__topbar .mail-compose-actions")).toBeNull();
  const back = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("返回会话"));
  expect(back).toBeDefined();
  await act(async () => {
    back?.click();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("Thread body");
  expect(container.querySelector(".thread-detail__timeline")).toBe(timeline);
  expect(timeline?.scrollTop).toBe(137);
  expect(document.activeElement).toBe(attachment);
  expect(container.querySelector<HTMLButtonElement>("button[aria-controls='thread-message-body-812']")?.getAttribute("aria-expanded")).toBe("true");
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/emails/812/thread")).toHaveLength(1);
});

test("keeps the nested return action available while mail detail loads and after it fails", async () => {
  const mailResolvers: Array<(value: unknown) => void> = [];
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/thread")) return Promise.resolve(response(threadResponse));
    return new Promise((resolve) => mailResolvers.push(resolve));
  });

  await renderThread(fetchMock);
  const attachment = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("附件 2"));
  await act(async () => {
    attachment?.click();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("返回会话");
  const backWhileLoading = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("返回会话"));
  await act(async () => {
    backWhileLoading?.click();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("Thread body");

  const attachmentAgain = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("附件 2"));
  await act(async () => {
    attachmentAgain?.click();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("返回会话");
  await act(async () => {
    mailResolvers.at(-1)?.(response(null, false, "邮件详情服务暂时不可用"));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("返回会话");
  expect(container.textContent).toContain("未找到邮件信息");
});

test("shows reply-latest in topbar and reply/forward in timeline message actions", async () => {
  const onOpenHumanCompose = vi.fn();
  const multiThread = {
    ...threadResponse,
    count: 2,
    emails: [
      { ...threadResponse.emails[0], id: 811, subject: "初始预算邮件", date: "2026-08-08T09:00:00+08:00" },
      threadResponse.emails[0],
    ],
  };
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/thread")) return Promise.resolve(response(multiThread));
    if (url.includes("/api/emails/812")) return Promise.resolve(response(mailResponse));
    return Promise.resolve(response(null, false, "not found"));
  });

  await renderThread(fetchMock, { onOpenHumanCompose });

  // Topbar has reply latest button
  const topbarReplyBtn = Array.from(container.querySelectorAll(".thread-detail__topbar button")).find(
    (btn) => btn.textContent?.includes("回复最新")
  );
  expect(topbarReplyBtn).toBeDefined();

  // Timeline action buttons have reply and forward
  const timelineButtons = Array.from(container.querySelectorAll<HTMLButtonElement>(".thread-message__actions button"));
  const replyBtn = timelineButtons.find((btn) => btn.textContent?.includes("回复"));
  const forwardBtn = timelineButtons.find((btn) => btn.textContent?.includes("转发"));
  expect(replyBtn).toBeDefined();
  expect(forwardBtn).toBeDefined();

  // Click reply in timeline -> opens the app-level human compose flow.
  await act(async () => {
    replyBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 812, replyScope: "sender" });
});

test("targets the same newest message as the timeline even when API order is unsorted", async () => {
  const onOpenHumanCompose = vi.fn();
  const latestThread = {
    ...threadResponse,
    count: 2,
    emails: [
      { ...threadResponse.emails[0], id: 20, subject: "最新来信", date: "2026-08-12T09:00:00+08:00" },
      { ...threadResponse.emails[0], id: 999, subject: "补录旧信", date: "2026-08-01T12:00:00+08:00" },
    ],
  };
  const fetchMock = vi.fn().mockImplementation((url: string) => (
    String(url).endsWith("/thread") ? Promise.resolve(response(latestThread)) : Promise.resolve(response(mailResponse))
  ));
  await renderThread(fetchMock, { onOpenHumanCompose });
  expect(container.querySelector(".thread-message__subject")?.textContent).toBe("最新来信");
  const topbar = container.querySelector(".thread-detail__topbar")!;
  expect(topbar.getAttribute("role")).toBe("toolbar");
  const summaryEl = container.querySelector(".thread-summary")!;
  expect(Boolean(topbar.compareDocumentPosition(summaryEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(topbar.querySelector(".thread-summary__count")).not.toBeNull();
  const splitToggle = topbar.querySelector<HTMLButtonElement>(".mail-compose-split__toggle")!;
  expect(splitToggle).not.toBeNull();
  await act(async () => splitToggle.click());
  const replyAll = Array.from(topbar.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((button) => button.textContent?.includes("回复全部"));
  expect(replyAll?.title).toContain("最新来信");
  const callsBeforeReply = fetchMock.mock.calls.length;
  await act(async () => replyAll?.click());
  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 20, replyScope: "all" });
  expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/thread"))).toHaveLength(1);
  expect(fetchMock).toHaveBeenCalledTimes(callsBeforeReply);
});

test("explains an outbound latest message and follows up its exact source", async () => {
  const onOpenHumanCompose = vi.fn();
  const outboundThread = {
    ...threadResponse,
    count: 2,
    emails: [
      { ...threadResponse.emails[0] },
      { ...threadResponse.emails[0], id: 813, subject: "我的补充", direction: "outbound" as const, from_name: "Me", date: "2026-08-10" },
    ],
  };
  await renderThread(vi.fn().mockResolvedValue(response(outboundThread)), { onOpenHumanCompose });
  const topbar = container.querySelector(".thread-detail__topbar")!;
  const followUp = Array.from(topbar.querySelectorAll("button")).find((button) => button.textContent?.includes("跟进最新"));
  expect(followUp).toBeDefined();
  expect(followUp?.title).toContain("原收件人");
  await act(async () => followUp?.click());
  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 813, replyScope: "sender" });
});

test("cannot bypass spam restrictions through the latest-message shortcut", async () => {
  const onOpenHumanCompose = vi.fn();
  const spamThread = { ...threadResponse, emails: [{ ...threadResponse.emails[0], triage_state: "spam" as const }] };
  await renderThread(vi.fn().mockResolvedValue(response(spamThread)), { onOpenHumanCompose });
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(".thread-detail__topbar .mail-compose-actions button"));
  expect(buttons).toHaveLength(2);
  expect(buttons.every((button) => button.disabled)).toBe(true);
  expect(container.querySelector(".thread-detail__topbar .mail-compose-actions__hint")).toBeNull();
  for (const button of buttons) await act(async () => button.click());
  expect(onOpenHumanCompose).not.toHaveBeenCalled();
});

test("silently refreshes on version bump without flashing loading state, closing nested mail, or resetting scroll", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => (
    url.endsWith("/thread") ? Promise.resolve(response(threadResponse)) : Promise.resolve(response(mailResponse))
  ));

  await renderThread(fetchMock, { version: 0 });
  const timelineEl = container.querySelector<HTMLDivElement>(".thread-detail__timeline");
  expect(timelineEl).toBeTruthy();
  if (timelineEl) timelineEl.scrollTop = 240;

  const openFullBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("查看完整邮件"));
  expect(openFullBtn).toBeDefined();
  await act(async () => {
    openFullBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("返回会话");

  // Bump version while nested mail is open; should stay mounted without loading placeholder
  await act(async () => {
    root.render(<ThreadDetail anchorEmailId={812} version={1} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain("正在加载会话线程");
  expect(container.textContent).toContain("返回会话");
  expect(timelineEl?.scrollTop).toBe(240);
});

test("preserves in-flight auto-read callback and manual unread state across silent version bumps", async () => {
  let resolveAutoRead!: (value: Response) => void;
  let readPatchCalls = 0;
  let serverReadState = 0;
  const onReadChanges = vi.fn();

  const unreadThread = {
    ...threadResponse,
    emails: threadResponse.emails.map((mail) => (
      mail.id === 812 ? { ...mail, is_read: serverReadState } : mail
    )),
  };

  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.endsWith("/thread")) {
      return Promise.resolve(response({
        ...unreadThread,
        emails: unreadThread.emails.map((mail) => (
          mail.id === 812 ? { ...mail, is_read: serverReadState } : mail
        )),
      }));
    }
    if (url.endsWith("/read") && init?.method === "PATCH") {
      readPatchCalls += 1;
      return new Promise<Response>((resolve) => {
        resolveAutoRead = resolve;
      });
    }
    return Promise.resolve(response(mailResponse));
  });

  await renderThread(fetchMock, { version: 0, onReadChanges });
  expect(readPatchCalls).toBe(1);

  // Silent version bump while auto-read PATCH is in flight must not send a second PATCH
  // or drop the first PATCH's onReadChanges callback.
  await act(async () => {
    root.render(<ThreadDetail anchorEmailId={812} version={1} onReadChanges={onReadChanges} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(readPatchCalls).toBe(1);

  await act(async () => {
    serverReadState = 1;
    resolveAutoRead(response({ success: true, id: 812, is_read: 1 }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onReadChanges).toHaveBeenCalledWith([{ emailId: 812, isRead: true }]);

  // Simulate user manually marking mail 812 unread on the server, then receiving a silent version refresh:
  // ThreadDetail must NOT auto-mark it read again.
  serverReadState = 0;
  await act(async () => {
    root.render(<ThreadDetail anchorEmailId={812} version={2} onReadChanges={onReadChanges} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(readPatchCalls).toBe(1);
});

test("disables thread agent prompt and provides bulk restore banner when thread contains spam", async () => {
  const onTriageChange = vi.fn();
  const spamThread = {
    ...threadResponse,
    emails: [{ ...threadResponse.emails[0], id: 912, triage_state: "spam" as const }],
  };
  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.endsWith("/thread")) return Promise.resolve(response(spamThread));
    if (url === "/api/emails/triage" && init?.method === "PATCH") {
      return Promise.resolve(response({ success: true, count: 1 }));
    }
    return Promise.resolve(response(mailResponse));
  });

  await renderThread(fetchMock, { onTriageChange });
  expect(container.textContent).toContain("垃圾邮件已禁用会话提示词");
  expect(container.querySelector(".thread-detail__topbar")?.textContent).not.toContain("复制提示词");

  const banner = container.querySelector(".thread-detail__spam-banner");
  expect(banner?.textContent).toContain("此会话包含 1 封垃圾邮件");
  const restoreBtn = banner?.querySelector<HTMLButtonElement>(".mail-detail__spam-banner-action");
  expect(restoreBtn).not.toBeNull();
  await act(async () => {
    restoreBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const restoreCall = fetchMock.mock.calls.find(([url, init]) => url === "/api/emails/triage" && init?.method === "PATCH");
  expect(JSON.parse(String(restoreCall?.[1]?.body))).toEqual({ email_ids: [912], state: "open" });
  expect(onTriageChange).toHaveBeenCalledWith(912, "open");
  expect(container.querySelector(".thread-detail__spam-banner")).toBeNull();
});

test("uses batched onTriageChanges once when restoring multiple spam emails in a thread", async () => {
  const onTriageChange = vi.fn();
  const onTriageChanges = vi.fn();
  const multiSpamThread = {
    ...threadResponse,
    emails: [
      { ...threadResponse.emails[0], id: 912, triage_state: "spam" as const },
      { ...threadResponse.emails[0], id: 913, triage_state: "spam" as const },
    ],
  };
  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.endsWith("/thread")) return Promise.resolve(response(multiSpamThread));
    if (url === "/api/emails/triage" && init?.method === "PATCH") {
      return Promise.resolve(response({ success: true, count: 2 }));
    }
    return Promise.resolve(response(mailResponse));
  });

  await renderThread(fetchMock, { onTriageChange, onTriageChanges });
  const restoreBtn = container.querySelector<HTMLButtonElement>(".thread-detail__spam-banner .mail-detail__spam-banner-action");
  expect(restoreBtn).not.toBeNull();
  await act(async () => {
    restoreBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const restoreCall = fetchMock.mock.calls.find(([url, init]) => url === "/api/emails/triage" && init?.method === "PATCH");
  expect(JSON.parse(String(restoreCall?.[1]?.body))).toEqual({ email_ids: [912, 913], state: "open" });
  expect(onTriageChanges).toHaveBeenCalledTimes(1);
  expect(onTriageChanges).toHaveBeenCalledWith([912, 913], "open");
  expect(onTriageChange).not.toHaveBeenCalled();
});

test("UI-19: hides duplicate timeline compose actions and expand/collapse/locate toolbar on singleton thread", async () => {
  const onOpenHumanCompose = vi.fn();
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/thread")) return Promise.resolve(response(threadResponse));
    if (url.includes("/api/emails/812")) return Promise.resolve(response(mailResponse));
    return Promise.resolve(response(null, false, "not found"));
  });

  await renderThread(fetchMock, { onOpenHumanCompose });

  const toolbarText = container.querySelector(".thread-timeline")?.textContent || "";
  expect(toolbarText).not.toContain("全部展开");
  expect(toolbarText).not.toContain("全部收起");
  expect(toolbarText).not.toContain("定位最新");
  expect(container.querySelectorAll(".thread-message__actions .mail-compose-actions")).toHaveLength(0);
  const actionLabels = Array.from(container.querySelectorAll(".thread-message__actions button")).map((b) => b.textContent?.trim() || "");
  expect(actionLabels).toEqual(["查看完整邮件", "附件 2", "行动项 1"]);
  expect(container.querySelector(".thread-detail__topbar")?.textContent).toContain("回复最新");
});

test("renders bottom quick-reply bar on non-spam threads and launches compose with initialBodyText", async () => {
  const onOpenHumanCompose = vi.fn();
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/thread")) return Promise.resolve(response(threadResponse));
    if (url.includes("/api/emails/812")) return Promise.resolve(response(mailResponse));
    return Promise.resolve(response(null, false, "not found"));
  });

  await renderThread(fetchMock, { onOpenHumanCompose });

  const form = container.querySelector<HTMLFormElement>('[data-testid="thread-quick-reply"]');
  expect(form).not.toBeNull();
  const input = form!.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "收到，明天上午同步进展。");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const replyAllBtn = Array.from(form!.querySelectorAll("button")).find((b) => b.textContent?.trim() === "回复全部");
  await act(async () => {
    replyAllBtn?.click();
  });
  expect(onOpenHumanCompose).toHaveBeenCalledWith({
    mode: "reply",
    sourceEmailId: 812,
    replyScope: "all",
    initialBodyText: "收到，明天上午同步进展。",
  });
  expect(input.value).toBe("");
});

test("hides bottom quick-reply bar when thread contains spam", async () => {
  const spamThread = {
    ...threadResponse,
    emails: [{ ...threadResponse.emails[0], id: 912, triage_state: "spam" as const }],
  };
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/thread")) return Promise.resolve(response(spamThread));
    return Promise.resolve(response(mailResponse));
  });

  await renderThread(fetchMock, { onOpenHumanCompose: vi.fn() });
  expect(container.querySelector('[data-testid="thread-quick-reply"]')).toBeNull();
});
