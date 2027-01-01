import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { MailList } from "./MailList";
import { Mail } from "../types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

const outboundMailWithLongRecipients: Mail = {
  id: 101,
  subject: "转发：关于项目材料线上提交安排的通知",
  to_addr:
    "recipient01@example.invalid, recipient02@example.invalid, recipient03@example.invalid, recipient04@example.invalid, recipient05@example.invalid, recipient06@example.invalid, recipient07@example.invalid, recipient08@example.invalid, recipient09@example.invalid, recipient10@example.invalid, recipient11@example.invalid, recipient12@example.invalid",
  date: "2026-08-12T17:59:00+08:00",
  level: "P1",
  direction: "outbound",
  has_attachment: 1,
};

const inboundMail: Mail = {
  id: 102,
  subject: "项目周报",
  from_name: "张三",
  from_addr: "zhangsan@example.invalid",
  date: "2026-08-12T16:30:00+08:00",
  level: "P0",
  direction: "inbound",
  action_count: 2,
};

test("renders outbound mail with formatted recipient prefix, title tooltip, and single-line metadata classes", async () => {
  const onSelect = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailList
        folder="outbound"
        mails={[outboundMailWithLongRecipients]}
        selectedId={101}
        onSelect={onSelect}
      />
    );
  });

  expect(container.textContent).toContain("转发：关于项目材料线上提交安排的通知");
  expect(container.textContent).toContain("发至: recipient01@example.invalid");
  expect(container.textContent).toContain("8月12日 17:59");
  expect(container.textContent).toContain("附件");

  const metaInfo = container.querySelector(".mail-row__meta-info") as HTMLSpanElement;
  expect(metaInfo).not.toBeNull();
  expect(metaInfo.getAttribute("title")).toBe(outboundMailWithLongRecipients.to_addr);

  const timeEl = container.querySelector(".mail-row__meta time") as HTMLTimeElement;
  expect(timeEl).not.toBeNull();

  const row = container.querySelector(".mail-row") as HTMLLIElement;
  expect(row.classList.contains("mail-row--selected")).toBe(true);
  expect(row.getAttribute("aria-current")).toBe("true");

  await act(async () => row.querySelector<HTMLButtonElement>(".mail-row__select")?.click());
  expect(onSelect).toHaveBeenCalledWith(outboundMailWithLongRecipients);
});

test("uses a semantic selection button without nesting controls inside it", async () => {
  const onSelect = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailList folder="inbound" mails={[inboundMail]} onSelect={onSelect} />);
  });

  const row = container.querySelector(".mail-row") as HTMLLIElement;
  const select = row.querySelector<HTMLButtonElement>(".mail-row__select");
  expect(select?.tagName).toBe("BUTTON");
  expect(select?.querySelector("button")).toBeNull();
  await act(async () => select?.click());
  expect(onSelect).toHaveBeenCalledWith(inboundMail);
});

test("does not select the row when a nested read control handles its own keyboard input", async () => {
  const onSelect = vi.fn();
  const onToggleRead = vi.fn();
  const unreadMail = { ...inboundMail, is_read: 0 };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailList folder="inbound" mails={[unreadMail]} onSelect={onSelect} onToggleRead={onToggleRead} />);
  });

  const readToggle = container.querySelector<HTMLButtonElement>(".mail-row__read-toggle");
  expect(readToggle).not.toBeNull();
  expect(readToggle?.parentElement?.classList.contains("mail-row")).toBe(true);
  await act(async () => readToggle?.click());
  expect(onToggleRead).toHaveBeenCalledWith(unreadMail, true);
  expect(onSelect).not.toHaveBeenCalled();
});

test("renders inbound mail sender name and action count signal", async () => {
  const onSelect = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailList folder="inbound" mails={[inboundMail]} onSelect={onSelect} />
    );
  });

  expect(container.textContent).toContain("项目周报");
  expect(container.textContent).toContain("张三");
  expect(container.textContent).toContain("待办 (2)");

  const metaInfo = container.querySelector(".mail-row__meta-info") as HTMLSpanElement;
  expect(metaInfo.getAttribute("title")).toBe("张三");
});

test("renders a safe highlighted match excerpt and the matched attachment name", async () => {
  const onOpenAttachmentMatch = vi.fn();
  const matchedMail: Mail = {
    ...inboundMail,
    snippet: "预算审批 needle 即将开始",
    match_fields: ["body"],
    match_excerpt: {
      field: "body",
      text: "预算审批 needle 即将开始",
      highlight_start: 5,
      highlight_end: 11,
      attachment_name: "预算表.xlsx",
    },
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <MailList
        folder="inbound"
        mails={[matchedMail]}
        onSelect={vi.fn()}
        onOpenAttachmentMatch={onOpenAttachmentMatch}
      />,
    );
  });
  const mark = container.querySelector("mark.mail-row__match-highlight");
  expect(mark?.textContent).toBe("needle");
  expect(container.textContent).toContain("预算审批 ");
  expect(container.textContent).toContain(" 即将开始");
  expect(container.textContent).toContain("预算表.xlsx");
  const attachmentButton = container.querySelector<HTMLButtonElement>(".mail-row__match-attachment--action");
  expect(attachmentButton?.getAttribute("aria-label")).toBe("打开命中附件：预算表.xlsx");
  await act(async () => attachmentButton?.click());
  expect(onOpenAttachmentMatch).toHaveBeenCalledWith(matchedMail);
});

test("renders interactive handled badge and triggers onToggleTriage when clicked", async () => {
  const onToggleTriage = vi.fn();
  const handledMail: Mail = {
    id: 103,
    subject: "已处理邮件",
    from_name: "李四",
    date: "2026-08-12T15:00:00+08:00",
    triage_state: "handled",
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailList
        folder="inbound"
        mails={[handledMail]}
        onSelect={vi.fn()}
        onToggleTriage={onToggleTriage}
      />
    );
  });

  const handledBtn = container.querySelector<HTMLButtonElement>(".mail-row__signals button");
  expect(handledBtn).not.toBeNull();
  expect(handledBtn?.getAttribute("title")).toBe("点击标记为未处理");
  expect(handledBtn?.textContent).toContain("✓ 已处理");

  await act(async () => handledBtn?.click());
  expect(onToggleTriage).toHaveBeenCalledWith(handledMail, "open");
});

test("hides read/unread toggle button on outbound mail rows", async () => {
  const outboundMail: Mail = {
    id: 201,
    subject: "已发邮件",
    to_addr: "alice@example.com",
    direction: "outbound",
    date: "2026-12-28T12:00:00+08:00",
    is_read: 1,
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailList
        folder="outbound"
        mails={[outboundMail]}
        onSelect={vi.fn()}
        onToggleRead={vi.fn()}
      />
    );
  });

  expect(container.querySelector(".mail-row__read-toggle")).toBeNull();
});

test("exposes full sender address and hides P2 badge in spam view, and shows spam badge outside spam view", async () => {
  const spamMail: Mail = {
    id: 301,
    subject: "伪装通知",
    from_name: "IT Support",
    from_addr: "attacker@example.invalid",
    direction: "inbound",
    date: "2026-12-28T12:00:00+08:00",
    level: "P2",
    triage_state: "spam",
    is_read: 1,
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailList folder="inbound" isSpamView mails={[spamMail]} onSelect={vi.fn()} />);
  });
  expect(container.querySelector(".mail-row__meta-info")?.textContent).toBe("IT Support <attacker@example.invalid>");
  expect(container.querySelector(".mail-row__topline [class*='badge']")).toBeNull();
  expect(container.querySelector(".mail-row__spam-badge")).toBeNull();

  await act(async () => {
    root?.render(<MailList folder="all" mails={[spamMail]} onSelect={vi.fn()} />);
  });
  expect(container.querySelector(".mail-row__spam-badge")?.textContent).toContain("垃圾邮件");
});

test("opens RowContextMenu on right-click with full actions for normal mail, allows Shift+right-click, and restricts spam mail", async () => {
  const onReply = vi.fn();
  const onForward = vi.fn();
  const onToggleRead = vi.fn();
  const onToggleTriage = vi.fn();
  const onMoveToSpam = vi.fn();
  const onRestoreFromSpam = vi.fn();

  const normalMail: Mail = {
    id: 401,
    subject: "评审确认",
    from_name: "林伟",
    from_addr: "linwei@example.com",
    direction: "inbound",
    date: "2026-12-30T10:00:00+08:00",
    is_read: 0,
    triage_state: "open",
  };
  const spamMail: Mail = {
    id: 402,
    subject: "可疑链接",
    from_name: "Unknown",
    from_addr: "sender@example.com",
    direction: "inbound",
    date: "2026-12-30T10:05:00+08:00",
    triage_state: "spam",
    is_read: 1,
  };

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailList
        folder="inbound"
        mails={[normalMail]}
        onSelect={vi.fn()}
        onReply={onReply}
        onForward={onForward}
        onToggleRead={onToggleRead}
        onToggleTriage={onToggleTriage}
        onMoveToSpam={onMoveToSpam}
        onRestoreFromSpam={onRestoreFromSpam}
      />,
    );
  });

  const row = container.querySelector<HTMLLIElement>("li.mail-row")!;
  const shiftEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, shiftKey: true, clientX: 80, clientY: 80 });
  await act(async () => {
    row.dispatchEvent(shiftEvent);
  });
  expect(shiftEvent.defaultPrevented).toBe(false);
  expect(document.body.querySelector('[data-testid="row-context-menu"]')).toBeNull();

  const openEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 140 });
  await act(async () => {
    row.dispatchEvent(openEvent);
  });
  expect(openEvent.defaultPrevented).toBe(true);

  const menu = document.body.querySelector<HTMLElement>('[data-testid="row-context-menu"]');
  expect(menu).not.toBeNull();
  expect(menu?.textContent).toContain("回复");
  expect(menu?.textContent).toContain("回复全部");
  expect(menu?.textContent).toContain("转发");
  expect(menu?.textContent).toContain("标为已读");
  expect(menu?.textContent).toContain("标为已处理");
  expect(menu?.textContent).toContain("移至垃圾邮件");

  await act(async () => {
    menu?.querySelector<HTMLButtonElement>('[data-menu-item="reply-all"]')?.click();
  });
  expect(onReply).toHaveBeenCalledWith(normalMail, "all");

  await act(async () => {
    root?.render(
      <MailList
        folder="inbound"
        isSpamView
        mails={[spamMail]}
        onSelect={vi.fn()}
        onReply={onReply}
        onForward={onForward}
        onToggleRead={onToggleRead}
        onToggleTriage={onToggleTriage}
        onMoveToSpam={onMoveToSpam}
        onRestoreFromSpam={onRestoreFromSpam}
      />,
    );
  });

  const spamRow = container.querySelector<HTMLLIElement>("li.mail-row")!;
  await act(async () => {
    spamRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 140 }));
  });
  const spamMenu = document.body.querySelector<HTMLElement>('[data-testid="row-context-menu"]');
  expect(spamMenu?.textContent).not.toContain("回复");
  expect(spamMenu?.textContent).not.toContain("转发");
  expect(spamMenu?.textContent).toContain("移出垃圾邮件");
  expect(spamMenu?.textContent).toContain("复制主题");

  await act(async () => {
    spamMenu?.querySelector<HTMLButtonElement>('[data-menu-item="restore-spam"]')?.click();
  });
  expect(onRestoreFromSpam).toHaveBeenCalledWith(spamMail);
});

test("hides P2 常规 badge across normal mailbox views while retaining P0/P1 and toggles batchModeActive class", async () => {
  const p2Mail: Mail = {
    id: 501,
    subject: "常规周会纪要",
    from_name: "周明川",
    from_addr: "zhou@example.com",
    direction: "inbound",
    date: "2027-01-01T09:00:00+08:00",
    level: "P2",
    is_read: 1,
  };
  const p1Mail: Mail = {
    ...p2Mail,
    id: 502,
    subject: "重要上线窗口确认",
    level: "P1",
  };
  const p0Mail: Mail = {
    ...p2Mail,
    id: 503,
    subject: "紧急故障复盘",
    level: "P0",
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailList folder="inbound" mails={[p2Mail, p1Mail, p0Mail]} onSelect={vi.fn()} />);
  });
  expect(container.querySelector("ul.mail-list")?.classList.contains("mail-list--batch-active")).toBe(false);
  const badges = Array.from(container.querySelectorAll(".mail-row__topline .zy-priority-badge")).map((el) => el.textContent);
  expect(badges).toEqual(["重要", "紧急"]);

  await act(async () => {
    root?.render(<MailList folder="inbound" mails={[p2Mail]} batchModeActive onSelect={vi.fn()} />);
  });
  expect(container.querySelector("ul.mail-list")?.classList.contains("mail-list--batch-active")).toBe(true);

  const onToggleSelect = vi.fn();
  await act(async () => {
    root?.render(<MailList folder="inbound" mails={[p2Mail, p1Mail]} batchModeActive={false} selectedIds={new Set([p1Mail.id])} onToggleSelect={onToggleSelect} onSelect={vi.fn()} />);
  });
  const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>("input.mail-row__checkbox"));
  expect(checkboxes[0]?.tabIndex).toBe(-1);
  expect(checkboxes[0]?.getAttribute("aria-hidden")).toBe("true");
  expect(checkboxes[1]?.tabIndex).toBe(0);
  expect(checkboxes[1]?.getAttribute("aria-hidden")).toBeNull();

  await act(async () => {
    root?.render(<MailList folder="inbound" mails={[p2Mail, p1Mail, p0Mail]} batchModeActive onToggleSelect={onToggleSelect} onSelect={vi.fn()} />);
  });
  const activeCheckboxes = Array.from(container.querySelectorAll<HTMLInputElement>("input.mail-row__checkbox"));
  expect(activeCheckboxes.every((el) => el.tabIndex === 0 && el.getAttribute("aria-hidden") === null)).toBe(true);

  // Focusing a checkbox and exiting batch mode moves focus to .mail-row__select instead of leaving focus on aria-hidden
  await act(async () => {
    activeCheckboxes[0]?.focus();
  });
  expect(document.activeElement).toBe(activeCheckboxes[0]);
  await act(async () => {
    root?.render(<MailList folder="inbound" mails={[p2Mail, p1Mail]} batchModeActive={false} onToggleSelect={onToggleSelect} onSelect={vi.fn()} />);
  });
  const firstRowSelect = container.querySelector<HTMLButtonElement>("li.mail-row .mail-row__select");
  expect(document.activeElement).toBe(firstRowSelect);

  // Outbound rows in mixed folder="all" lists never render checkboxes even in batch mode
  const outboundMail: Mail = { ...p2Mail, id: 504, direction: "outbound", subject: "发出的确认函" };
  await act(async () => {
    root?.render(<MailList folder="all" mails={[outboundMail, p1Mail]} batchModeActive onToggleSelect={onToggleSelect} onSelect={vi.fn()} />);
  });
  const rows = Array.from(container.querySelectorAll<HTMLLIElement>("li.mail-row"));
  expect(rows[0]?.querySelector("input.mail-row__checkbox")).toBeNull();
  expect(rows[1]?.querySelector("input.mail-row__checkbox")).not.toBeNull();
});
