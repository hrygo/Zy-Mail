import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ThreadTimeline } from "./ThreadTimeline";
import { ThreadData } from "../types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const data: ThreadData = {
  thread_id: "thread-timeline",
  count: 3,
  summary: {
    thread_id: "thread-timeline",
    subject: "预算评审与调整方案",
    highest_level: "P1",
    participants: [
      { name: "Alice", email: "alice@example.com" },
      { name: "Bob", email: "bob@example.com" },
      { name: "Carol", email: "carol@example.com" },
    ],
    participant_count: 3,
    first_date: "2026-08-09",
    latest_date: "2026-08-10",
    attachment_count: 2,
    pending_action_count: 1,
  },
  emails: [
    {
      id: 3,
      subject: "调整方案",
      direction: "inbound",
      from_name: "Carol",
      from_addr: "carol@example.com",
      to_addr: "me@example.com",
      date: "2026-08-10T11:30:00+08:00",
      text_body: "Third full body",
      level: "P0",
      attachment_count: 0,
      action_count: 0,
    },
    {
      id: 1,
      subject: "预算初稿",
      direction: "inbound",
      from_name: "Alice",
      from_addr: "alice@example.com",
      to_addr: "me@example.com",
      date: "2026-08-09T09:00:00+08:00",
      text_body: "First full body",
      level: "P1",
      attachment_count: 0,
      action_count: 0,
    },
    {
      id: 2,
      subject: "预算反馈",
      direction: "outbound",
      from_name: "Me",
      from_addr: "me@example.com",
      to_addr: "bob@example.com",
      date: "2026-08-09T10:00:00+08:00",
      text_body: "Second full body",
      level: "P2",
      attachment_count: 2,
      action_count: 1,
    },
  ],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("groups the correspondence rail, focuses the anchor, and keeps all bodies collapsed by default", async () => {
  const scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: scrollIntoView });
  const onOpenMail = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={data} focusId={3} onOpenMail={onOpenMail} />);
    await Promise.resolve();
  });

  expect(container.textContent).toContain("8月9日");
  expect(container.textContent).toContain("8月10日");
  expect(container.textContent).toContain("最新");
  expect(container.querySelector(".thread-message__sender")?.textContent).toBe("Carol");
  expect(container.querySelector("#thread-message-body-1")?.hasAttribute("hidden")).toBe(true);
  expect(container.querySelector("#thread-message-body-3")?.hasAttribute("hidden")).toBe(true);
  expect(container.querySelector("#thread-message-body-1")?.parentElement?.className).toContain("thread-message__expansion--collapsed");
  expect(container.querySelector("#thread-message-body-3")?.parentElement?.className).toContain("thread-message__expansion--collapsed");
  expect(scrollIntoView).toHaveBeenCalled();

  const messageThreeHeader = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-controls]")).find((button) => button.textContent?.includes("Carol"));
  await act(async () => {
    messageThreeHeader?.click();
    await Promise.resolve();
  });
  expect(container.querySelector("#thread-message-body-3")?.hasAttribute("hidden")).toBe(false);
  expect(container.querySelector("#thread-message-body-3")?.textContent).toContain("Third full body");

  const expandAll = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("全部展开"));
  await act(async () => {
    expandAll?.click();
    await Promise.resolve();
  });
  expect(Array.from(container.querySelectorAll("[aria-expanded]"))).toHaveLength(3);
  expect(Array.from(container.querySelectorAll("[aria-expanded]")).every((element) => element.getAttribute("aria-expanded") === "true")).toBe(true);
  expect(Array.from(container.querySelectorAll(".thread-message__expansion")).every((element) => element.classList.contains("thread-message__expansion--expanded"))).toBe(true);

  const collapseAll = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("全部收起"));
  await act(async () => {
    collapseAll?.click();
    await Promise.resolve();
  });
  expect(Array.from(container.querySelectorAll("[aria-expanded]")).every((element) => element.getAttribute("aria-expanded") === "false")).toBe(true);
  expect(Array.from(container.querySelectorAll(".thread-message__expansion")).every((element) => element.classList.contains("thread-message__expansion--collapsed"))).toBe(true);
});

test("marks an unread inbound message locally after its body loads", async () => {
  const unreadData: ThreadData = {
    ...data,
    count: 1,
    emails: [{ ...data.emails[0], is_read: 0 }],
  };
  const detail = {
    email: {
      ...unreadData.emails[0],
      text_body: "Loaded body",
      html_body: "",
      is_read: 0,
    },
    actions: [],
    attachments: [],
  };
  const loadMailDetail = vi.fn().mockResolvedValue(detail);
  const markRead = vi.fn().mockResolvedValue(undefined);
  const onReadChange = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(
      <ThreadTimeline
        data={unreadData}
        focusId={3}
        onOpenMail={vi.fn()}
        loadMailDetail={loadMailDetail}
        markRead={markRead}
        onReadChange={onReadChange}
      />,
    );
    await Promise.resolve();
  });

  const header = container.querySelector<HTMLButtonElement>("button[aria-controls='thread-message-body-3']");
  await act(async () => {
    header?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(markRead).toHaveBeenCalledWith([3], true, expect.any(AbortSignal));
  expect(onReadChange).toHaveBeenCalledWith(3, true);
  expect(container.textContent).toContain("Loaded body");
});

test("locates the actual latest mail without resetting an already expanded earlier mail", async () => {
  const scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: scrollIntoView });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={data} focusId={1} onOpenMail={vi.fn()} />);
    await Promise.resolve();
  });

  const messageOneHeader = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-controls]")).find((button) => button.textContent?.includes("Alice"));
  await act(async () => {
    messageOneHeader?.click();
    await Promise.resolve();
  });

  expect(container.querySelector("#thread-message-body-1")?.hasAttribute("hidden")).toBe(false);
  expect(container.querySelector("#thread-message-body-3")?.hasAttribute("hidden")).toBe(true);
  const initialScrollCalls = scrollIntoView.mock.calls.length;

  const locateLatest = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "定位最新");
  expect(locateLatest).toBeDefined();
  await act(async () => {
    locateLatest?.click();
    await Promise.resolve();
  });

  expect(container.querySelector("#thread-message-body-1")?.hasAttribute("hidden")).toBe(false);
  expect(container.querySelector("#thread-message-body-2")?.hasAttribute("hidden")).toBe(true);
  expect(container.querySelector("#thread-message-body-3")?.hasAttribute("hidden")).toBe(false);
  expect(container.querySelector("#thread-message-body-3")?.textContent).toContain("Third full body");
  expect(scrollIntoView.mock.calls.length).toBe(initialScrollCalls + 1);
  expect(scrollIntoView.mock.instances.at(-1)).toBe(container.querySelector("#thread-message-body-3")?.closest(".thread-message"));
  expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "center", behavior: "smooth" });
});

test("marks the latest mail by its actual timestamp when formats are mixed", async () => {
  const mixedData: ThreadData = {
    ...data,
    count: 2,
    emails: [
      { ...data.emails[0], id: 20, subject: "Earlier actual instant", date: "2026-08-10T00:30:00+08:00" },
      { ...data.emails[1], id: 21, subject: "Later actual instant", date: "2026-08-09T17:00:00.000Z" },
    ],
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={mixedData} focusId={20} onOpenMail={vi.fn()} />);
    await Promise.resolve();
  });

  expect(container.querySelector(".thread-message__latest")?.closest("button")?.textContent).toContain("Later actual instant");
});

test("uses instant scrolling for locate latest when reduced motion is preferred", async () => {
  const scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: scrollIntoView });
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" })));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={data} focusId={1} onOpenMail={vi.fn()} />);
    await Promise.resolve();
  });

  const locateLatest = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "定位最新");
  expect(locateLatest).toBeDefined();
  await act(async () => {
    locateLatest?.click();
    await Promise.resolve();
  });

  expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "center", behavior: "auto" });
});

test("opens a message from the timeline without nesting action controls in the disclosure", async () => {
  const onOpenMail = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={data} focusId={3} onOpenMail={onOpenMail} />);
    await Promise.resolve();
  });

  const messageTwoHeader = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-controls]")).find((button) => button.textContent?.includes("预算反馈"));
  await act(async () => {
    messageTwoHeader?.click();
    await Promise.resolve();
  });
  const attachmentButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("附件 2"));
  expect(attachmentButton).toBeDefined();
  expect(attachmentButton?.closest("button[aria-controls]")).toBeNull();
  await act(async () => {
    attachmentButton?.click();
    await Promise.resolve();
  });
  expect(onOpenMail).toHaveBeenCalledWith(2, "attachments");
});

test("keeps direction text and focusable disclosures available without CSS", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={data} focusId={3} onOpenMail={vi.fn()} />);
    await Promise.resolve();
  });

  const timeline = container.querySelector(".thread-timeline");
  expect(timeline?.textContent).toContain("收件");
  expect(timeline?.textContent).toContain("发件");
  const disclosures = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-controls]"));
  expect(disclosures).toHaveLength(data.emails.length);
  expect(disclosures.every((button) => button.type === "button" && button.tabIndex >= 0)).toBe(true);
  expect(disclosures.every((button) => button.getAttribute("aria-expanded") !== null)).toBe(true);
});

test("uses a timeline-specific panel class so the parent owns scrolling", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={data} focusId={3} onOpenMail={vi.fn()} />);
    await Promise.resolve();
  });

  const panel = container.querySelector("[aria-label='会话通信轨迹']");
  expect(panel?.classList.contains("thread-timeline-panel")).toBe(true);
  expect(panel?.classList.contains("thread-detail")).toBe(false);
});

test("loads rich HTML for an expanded message and keeps the plain body while loading", async () => {
  const detail = deferred<unknown>();
  const loadMailDetail = vi.fn().mockReturnValue(detail.promise);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(
      <ThreadTimeline
        data={data}
        focusId={3}
        onOpenMail={vi.fn()}
        loadMailDetail={loadMailDetail}
      />,
    );
    await Promise.resolve();
  });

  const messageHeader = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-controls]")).find((button) => button.textContent?.includes("Carol"));
  await act(async () => {
    messageHeader?.click();
    await Promise.resolve();
  });

  expect(loadMailDetail).toHaveBeenCalledWith(3, expect.any(AbortSignal));
  expect(container.textContent).toContain("Third full body");
  expect(container.textContent).toContain("正在加载邮件正文");

  await act(async () => {
    detail.resolve({
      email: { id: 3, text_body: "Third full body", html_body: "<p><strong>富媒体最新回复</strong></p>" },
      actions: [],
      attachments: [],
      threadMails: [],
    });
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector(".rich-email-body strong")?.textContent).toBe("富媒体最新回复");
});

test("loads an expanded history message and offers retry after a detail failure", async () => {
  let calls = 0;
  const loadMailDetail = vi.fn().mockImplementation(async (id: number) => {
    calls += 1;
    if (id === 3 && calls === 1) throw new Error("detail unavailable");
    return {
      email: { id, text_body: `Loaded ${id}`, html_body: `<p>Loaded <strong>${id}</strong></p>` },
      actions: [],
      attachments: [],
      threadMails: [],
    };
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={data} focusId={3} onOpenMail={vi.fn()} loadMailDetail={loadMailDetail} />);
    await Promise.resolve();
  });

  const messageHeader = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-controls]")).find((button) => button.textContent?.includes("Carol"));
  await act(async () => {
    messageHeader?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("正文加载失败");
  const retry = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("重试正文"));
  expect(retry).toBeDefined();

  await act(async () => {
    retry?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.querySelector(".rich-email-body strong")?.textContent).toBe("3");

  const older = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-controls]"))
    .find((button) => button.textContent?.includes("预算反馈"));
  await act(async () => {
    older?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(loadMailDetail).toHaveBeenCalledWith(2, expect.any(AbortSignal));
  expect(container.querySelector("#thread-message-body-2 .rich-email-body strong")?.textContent).toBe("2");
});

test("ignores a stale rich-body response after the timeline changes", async () => {
  const stale = deferred<unknown>();
  const current = deferred<unknown>();
  const nextData = { ...data, thread_id: "thread-next", emails: [data.emails.find((mail) => mail.id === 3)!] };
  const loadMailDetail = vi.fn()
    .mockImplementationOnce(() => stale.promise)
    .mockImplementationOnce(() => current.promise);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={data} focusId={3} onOpenMail={vi.fn()} loadMailDetail={loadMailDetail} />);
    await Promise.resolve();
  });

  const messageHeader = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-controls]")).find((button) => button.textContent?.includes("Carol"));
  await act(async () => {
    messageHeader?.click();
    await Promise.resolve();
  });

  await act(async () => {
    root?.render(<ThreadTimeline data={nextData} focusId={3} onOpenMail={vi.fn()} loadMailDetail={loadMailDetail} />);
    await Promise.resolve();
  });

  const nextMessageHeader = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-controls]")).find((button) => button.textContent?.includes("Carol"));
  await act(async () => {
    nextMessageHeader?.click();
    await Promise.resolve();
  });

  stale.resolve({ email: { id: 3, text_body: "stale", html_body: "<p>stale</p>" }, actions: [], attachments: [], threadMails: [] });
  current.resolve({ email: { id: 3, text_body: "current", html_body: "<p>current</p>" }, actions: [], attachments: [], threadMails: [] });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.textContent).toContain("current");
  expect(container.textContent).not.toContain("stale");
});

test("maintains monotonic date order even when backfilled emails have higher ids", async () => {
  const disorderedData: ThreadData = {
    thread_id: "thread-backfill-order",
    count: 3,
    summary: {
      thread_id: "thread-backfill-order",
      subject: "回补邮件排序测试",
      highest_level: "P2",
      participants: [{ name: "Dave", email: "dave@example.com" }],
      participant_count: 1,
      first_date: "2026-08-01",
      latest_date: "2026-08-05",
      attachment_count: 0,
      pending_action_count: 0,
    },
    emails: [
      {
        id: 100, // backfilled earlier mail with higher id
        subject: "更早的历史邮件",
        direction: "inbound",
        from_name: "Dave",
        from_addr: "dave@example.com",
        date: "2026-08-01T09:00:00+08:00",
        level: "P2",
        attachment_count: 0,
        action_count: 0,
      },
      {
        id: 10, // normal captured newer mail with lower id
        subject: "最新的讨论邮件",
        direction: "inbound",
        from_name: "Dave",
        from_addr: "dave@example.com",
        date: "2026-08-05T15:00:00+08:00",
        level: "P2",
        attachment_count: 0,
        action_count: 0,
      },
      {
        id: 101, // another backfilled earlier mail
        subject: "更早的另一封邮件",
        direction: "inbound",
        from_name: "Dave",
        from_addr: "dave@example.com",
        date: "2026-08-01T10:00:00+08:00",
        level: "P2",
        attachment_count: 0,
        action_count: 0,
      },
    ],
  };

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={disorderedData} focusId={10} onOpenMail={vi.fn()} />);
    await Promise.resolve();
  });

  // Check date dividers are in monotonic order: 8月5日 first, then 8月1日
  const dividers = Array.from(container.querySelectorAll(".thread-date-divider"))
    .map((el) => el.textContent?.trim());
  expect(dividers).toEqual(["8月5日", "8月1日"]);

  // And latest mail is the 8月5日 one
  expect(container.textContent).toContain("最新");
  const firstSender = container.querySelector(".thread-message__subject")?.textContent;
  expect(firstSender).toBe("最新的讨论邮件");
});

test("collapses historical read messages into compact single-line rows while keeping latest, current, and unread standard", async () => {
  const mixedReadData: ThreadData = {
    ...data,
    count: 4,
    emails: [
      { ...data.emails[0], id: 40, subject: "最新回复", date: "2026-08-11T10:00:00+08:00", is_read: 1, text_body: "Latest body" },
      { ...data.emails[1], id: 30, subject: "当前锚点", date: "2026-08-10T10:00:00+08:00", is_read: 1, text_body: "Current body" },
      { ...data.emails[1], id: 20, subject: "未读历史", date: "2026-08-09T12:00:00+08:00", is_read: 0, text_body: "Unread history body" },
      { ...data.emails[2], id: 10, subject: "已读历史", date: "2026-08-09T09:00:00+08:00", is_read: 1, text_body: "Read history snippet" },
    ],
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root.render(<ThreadTimeline data={mixedReadData} focusId={30} onOpenMail={vi.fn()} />);
    await Promise.resolve();
  });

  const rows = Array.from(container.querySelectorAll<HTMLElement>(".thread-message"));
  expect(rows).toHaveLength(4);
  expect(rows[0].getAttribute("data-compact")).toBe("false"); // latest
  expect(rows[1].getAttribute("data-compact")).toBe("false"); // current anchor
  expect(rows[2].getAttribute("data-compact")).toBe("false"); // unread
  expect(rows[3].getAttribute("data-compact")).toBe("true"); // historical read
  expect(rows[3].classList.contains("thread-message--compact")).toBe(true);
  expect(rows[3].querySelector(".thread-message__inline-summary")?.textContent).toContain("Read history snippet");
  expect(rows[3].querySelector(".thread-message__summary")).toBeNull();
});
