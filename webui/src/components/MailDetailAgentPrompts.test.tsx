import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MailDetail } from "./MailDetail";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let writeText: ReturnType<typeof vi.fn>;

const detailResponse = {
  email: {
    id: 7,
    message_id: "<mail-7@example.com>",
    subject: "预算评审",
    from_name: "Alice",
    from_addr: "alice@example.com",
    date: "2026-08-10T10:00:00+08:00",
    text_body: "请评审预算。",
    to_list: '["me@example.com"]',
  },
  actions: [{
    id: 31,
    email_id: 7,
    description: "周五前完成预算评审",
    status: "pending",
    priority: "high",
  }],
  attachments: [
    {
      id: 21,
      remote_id: "part-21",
      filename: "方案.pdf",
      mime_type: "application/pdf",
      size: 1024,
      availability: "preview",
      preview_kind: "none",
      content_url: "/api/attachments/21/content",
      download_url: "/api/attachments/21/download",
    },
    {
      id: 22,
      remote_id: "part-22",
      filename: "预算.xlsx",
      mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 2048,
      availability: "not_extracted",
      preview_kind: "none",
    },
  ],
  threadMails: [],
};

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => {
    if (url === "/api/emails/7/thread") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          thread_id: "thread-7",
          count: 1,
          summary: {
            thread_id: "thread-7",
            subject: "预算评审",
            highest_level: "P0",
            participants: [{ name: "Alice", email: "alice@example.com" }],
            participant_count: 1,
            first_date: "2026-08-10",
            latest_date: "2026-08-10",
            attachment_count: 2,
            pending_action_count: 1,
          },
          emails: [{
            id: 7,
            message_id: "<mail-7@example.com>",
            subject: "预算评审",
            direction: "inbound",
            from_name: "Alice",
            from_addr: "alice@example.com",
            date: "2026-08-10T10:00:00+08:00",
            text_body: "请评审预算。",
            level: "P0",
            attachment_count: 2,
            action_count: 1,
          }],
        }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => detailResponse });
  }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderMailDetail() {
  await act(async () => {
    root.render(<MailDetail id={7} />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

function button(name: string, exact = false): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find((item) => {
    const label = item.getAttribute("aria-label");
    const text = item.textContent?.trim() || "";
    return label === name || (exact ? text === name : text.includes(name));
  });
  if (!found) throw new Error(`Button not found: ${name}`);
  return found;
}

function buttons(name: string): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll("button")).filter((item) => (
    item.getAttribute("aria-label") === name || item.textContent?.includes(name)
  ));
}

async function click(target: HTMLButtonElement) {
  await act(async () => {
    target.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

test("offers one locator action for a loaded email", async () => {
  await renderMailDetail();

  await click(button("交给 Agent", true));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("邮件 ID：7"));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("`zy-mail` Skill"));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("截止时间"));

  await click(button("行动项 (1)"));
  expect(buttons("交给 Agent")).toHaveLength(1);

  await click(button("会话线程"));
  expect(buttons("交给 Agent")).toHaveLength(2);
});

test("keeps one title-level Agent action without menus or prompt preview", async () => {
  await renderMailDetail();

  expect(container.querySelector(".mail-detail__native-header button[aria-label='交给 Agent']")).not.toBeNull();
  expect(container.querySelectorAll("button[aria-label='交给 Agent']")).toHaveLength(1);
  expect(container.querySelector("button[aria-label='选择 Agent 分析场景']")).toBeNull();
  expect(container.querySelector("button[aria-label='查看提示词']")).toBeNull();
});

test("copies all-attachment and exact single-attachment locator inputs", async () => {
  await renderMailDetail();
  await click(button("附件 (2)"));

  const agentActions = buttons("交给 Agent");
  expect(agentActions).toHaveLength(4);

  await click(agentActions[1]);
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("附件 ID：21"));
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("附件 ID：22"));
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("`query` 路由"));

  await click(agentActions[3]);
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("附件 ID：22"));
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('远程标识："part-22"'));
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining(JSON.stringify("预算.xlsx")));
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("`query` 路由"));
});

test("shows only the exact attachment action when an email has one attachment", async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    json: async () => ({ ...detailResponse, attachments: [detailResponse.attachments[0]] }),
  } as Response);
  await renderMailDetail();
  await click(button("附件 (1)"));

  expect(buttons("交给 Agent")).toHaveLength(2);
});

test("does not expose attachment actions when the email has no attachments", async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    json: async () => ({ ...detailResponse, attachments: [] }),
  } as Response);
  await renderMailDetail();
  const emptyAttachmentsTab = Array.from(container.querySelectorAll("button"))
    .find((el) => el.textContent?.trim() === "附件 (0)");
  expect(emptyAttachmentsTab).toBeUndefined();

  expect(buttons("交给 Agent")).toHaveLength(1);
});

test("keeps the email detail usable when an email locator is invalid", async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    json: async () => ({ ...detailResponse, email: { ...detailResponse.email, id: 0 } }),
  } as Response);
  await renderMailDetail();

  expect(container.textContent).toContain("无法生成提示词：邮件定位信息无效");
  expect(buttons("交给 Agent")).toHaveLength(0);
  expect(button("邮件正文", true)).toBeDefined();
});

test("isolates an invalid attachment locator without hiding valid attachment actions", async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      ...detailResponse,
      attachments: [
        { ...detailResponse.attachments[0], id: 0 },
        detailResponse.attachments[1],
      ],
    }),
  } as Response);
  await renderMailDetail();
  await click(button("附件 (2)"));

  expect(container.textContent).toContain("无法生成提示词：附件定位信息无效");
  expect(buttons("交给 Agent")).toHaveLength(2);
});
