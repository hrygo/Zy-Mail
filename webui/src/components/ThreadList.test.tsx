import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ThreadList } from "./ThreadList";
import { ThreadSummary } from "../types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

const firstThread: ThreadSummary = {
  thread_id: "thread-budget",
  anchor_email_id: 7,
  subject: "预算评审与调整方案",
  latest_date: "2026-08-10T23:30:00+08:00",
  latest_direction: "inbound",
  latest_from_name: "张三",
  latest_from_addr: "zhangsan@example.com",
  latest_snippet: "请审阅最新预算调整方案。",
  highest_level: "P0",
  participants: [
    { name: "张三", email: "zhangsan@example.com" },
    { name: "李四", email: "lisi@example.com" },
  ],
  participant_count: 5,
  message_count: 6,
  inbound_count: 4,
  outbound_count: 2,
  unread_count: 2,
  attachment_count: 3,
  pending_action_count: 1,
};

const emptySignalsThread: ThreadSummary = {
  thread_id: null,
  anchor_email_id: 8,
  subject: "已归档通知",
  latest_date: "2026-08-09T09:00:00+08:00",
  latest_direction: "outbound",
  latest_snippet: "已处理。",
  highest_level: null,
  participants: [],
  participant_count: 0,
  message_count: 1,
  inbound_count: 0,
  outbound_count: 1,
  unread_count: 0,
  attachment_count: 0,
  pending_action_count: 0,
};

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

test("renders thread information layers, selected state, and conditional signals", async () => {
  const onSelect = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<ThreadList threads={[firstThread, emptySignalsThread]} selectedAnchorId={firstThread.anchor_email_id} onSelect={onSelect} />);
  });

  expect(container.textContent).toContain("预算评审与调整方案");
  expect(container.textContent).toContain("6 封");
  expect(container.textContent).toContain("4 收 · 2 发");
  expect(container.textContent).toContain("张三、李四等 5 人");
  expect(container.textContent).toContain("最新收到");
  expect(container.textContent).toContain("2 未读");
  expect(container.textContent).toContain("3 附件");
  expect(container.textContent).toContain("1 待办");

  const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('ul[role="list"] li button'));
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row instanceof HTMLButtonElement)).toBe(true);
  expect(rows[0].getAttribute("aria-current")).toBe("true");
  expect(rows[1].textContent).not.toContain("未读");
  expect(rows[1].textContent).not.toContain("附件");
  expect(rows[1].textContent).not.toContain("待办");

  await act(async () => rows[0].click());
  expect(onSelect).toHaveBeenCalledWith(firstThread);
});

test("opens RowContextMenu on right-click with thread actions, allows Shift+right-click, and hides reply/forward in spam view", async () => {
  const onSelect = vi.fn();
  const onReplyLatest = vi.fn();
  const onForwardLatest = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <ThreadList
        threads={[firstThread]}
        onSelect={onSelect}
        onReplyLatest={onReplyLatest}
        onForwardLatest={onForwardLatest}
      />,
    );
  });

  const item = container.querySelector<HTMLLIElement>('ul[role="list"] li')!;
  const shiftEvt = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, shiftKey: true, clientX: 50, clientY: 60 });
  await act(async () => {
    item.dispatchEvent(shiftEvt);
  });
  expect(shiftEvt.defaultPrevented).toBe(false);
  expect(document.querySelector('[data-testid="row-context-menu"]')).toBeNull();

  const normalEvt = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 120 });
  await act(async () => {
    item.dispatchEvent(normalEvt);
  });
  expect(normalEvt.defaultPrevented).toBe(true);
  const menu = document.querySelector<HTMLElement>('[data-testid="row-context-menu"]')!;
  const normalLabels = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
  expect(normalLabels).toEqual(["打开会话", "回复最新邮件", "回复全部", "转发最新邮件", "复制主题"]);

  await act(async () => {
    menu.querySelector<HTMLButtonElement>('[data-menu-item="reply-latest"]')!.click();
  });
  expect(onReplyLatest).toHaveBeenCalledWith(firstThread, "sender");

  await act(async () => {
    root?.render(
      <ThreadList
        threads={[firstThread]}
        isSpamView
        onSelect={onSelect}
        onReplyLatest={onReplyLatest}
        onForwardLatest={onForwardLatest}
      />,
    );
  });
  const spamItem = container.querySelector<HTMLLIElement>('ul[role="list"] li')!;
  await act(async () => {
    spamItem.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 120 }));
  });
  const spamMenu = document.querySelector<HTMLElement>('[data-testid="row-context-menu"]')!;
  const spamLabels = Array.from(spamMenu.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
  expect(spamLabels).toEqual(["打开隔离会话", "复制主题"]);
});

test("hides P2 常规 badge on thread rows while keeping P0/P1 visible", async () => {
  const p2Thread: ThreadSummary = {
    ...firstThread,
    thread_id: "thread-p2",
    anchor_email_id: 99,
    subject: "常规同步会话",
    highest_level: "P2",
  };
  const p1Thread: ThreadSummary = {
    ...firstThread,
    thread_id: "thread-p1",
    anchor_email_id: 98,
    subject: "重要评审会话",
    highest_level: "P1",
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<ThreadList threads={[p2Thread, p1Thread, firstThread]} onSelect={vi.fn()} />);
  });

  const badges = Array.from(container.querySelectorAll(".thread-row__topline .zy-priority-badge")).map((el) => el.textContent);
  expect(badges).toEqual(["重要", "紧急"]);
});
