import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { MailComposeActions } from "./MailComposeActions";

const mail = { id: 29, subject: "预算评审", from_name: "Alice", from_addr: "alice@example.com", direction: "inbound" as const };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
});

async function renderActions(props: Partial<React.ComponentProps<typeof MailComposeActions>> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<MailComposeActions mail={mail} {...props} />));
}

test("uses explicit reply scopes while leaving recipient and thread resolution to compose", async () => {
  const onOpenHumanCompose = vi.fn();
  await renderActions({ onOpenHumanCompose });
  expect(container.querySelector(".mail-compose-actions__hint")).toBeNull();
  const group = container.querySelector('[role="group"]');
  expect(group?.getAttribute("aria-label")).toContain(mail.subject);
  const buttons = Array.from(group!.querySelectorAll("button"));
  expect(buttons).toHaveLength(3);
  expect(buttons.every((button) => button.type === "button" && !button.disabled && button.tabIndex >= 0)).toBe(true);
  for (const button of buttons) await act(async () => button.click());
  expect(onOpenHumanCompose.mock.calls).toEqual([
    [{ mode: "reply", sourceEmailId: 29, replyScope: "sender" }],
    [{ mode: "reply", sourceEmailId: 29, replyScope: "all" }],
    [{ mode: "forward", sourceEmailId: 29 }],
  ]);
});

test("discloses carried source attachments in button titles without adding an extra text row", async () => {
  await renderActions({ onOpenHumanCompose: vi.fn(), attachmentCount: 2 });
  expect(container.querySelector(".mail-compose-actions__hint")).toBeNull();
  const replyBtn = container.querySelector("button");
  expect(replyBtn?.title).toContain("将一并带入原信 2 个附件");
});

test("explains that following up an outbound message targets its original recipients", async () => {
  const onOpenHumanCompose = vi.fn();
  await renderActions({ mail: { ...mail, direction: "outbound", from_name: "Me" }, onOpenHumanCompose, latest: true });
  const followUp = container.querySelector("button");
  expect(followUp?.textContent).toContain("继续跟进最新");
  expect(followUp?.title).toContain("原收件人");
  expect(container.querySelector(".mail-compose-actions__hint")).toBeNull();
  await act(async () => followUp?.click());
  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 29, replyScope: "sender" });
});

test("keeps unavailable entry points inert and exposes a visible accessible reason", async () => {
  await renderActions({ compact: true });
  const hint = container.querySelector(".mail-compose-actions__hint");
  expect(hint?.textContent).toContain("当前视图无法打开写邮件");
  const buttons = Array.from(container.querySelectorAll("button"));
  expect(buttons.every((button) => button.disabled && button.getAttribute("aria-describedby") === hint?.id)).toBe(true);
});

test("blocks every compose intent for spam instead of letting reply-all bypass the restriction", async () => {
  const onOpenHumanCompose = vi.fn();
  await renderActions({ mail: { ...mail, triage_state: "spam" }, onOpenHumanCompose, compact: true });
  const buttons = Array.from(container.querySelectorAll("button"));
  expect(buttons.every((button) => button.disabled)).toBe(true);
  expect(container.querySelector(".mail-compose-actions__hint")?.textContent).toContain("垃圾邮件已禁用回复与转发");
  for (const button of buttons) await act(async () => button.click());
  expect(onOpenHumanCompose).not.toHaveBeenCalled();
});

test("merged split mode keeps primary reply as one click and reveals reply-all and forward in menu", async () => {
  const onOpenHumanCompose = vi.fn();
  await renderActions({ onOpenHumanCompose, merged: true });
  const split = container.querySelector(".mail-compose-split");
  expect(split).not.toBeNull();
  expect(split!.classList.contains("mail-compose-split--primary")).toBe(true);
  const mainBtn = split!.querySelector(".mail-compose-split__main") as HTMLButtonElement;
  const toggleBtn = split!.querySelector(".mail-compose-split__toggle") as HTMLButtonElement;
  expect(mainBtn.textContent).toContain("回复");
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
  expect(toggleBtn.getAttribute("title")).toBeNull();
  expect(toggleBtn.querySelector("svg")).not.toBeNull();

  await act(async () => mainBtn.click());
  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 29, replyScope: "sender" });

  await act(async () => toggleBtn.click());
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
  const menuItems = Array.from(container.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
  expect(menuItems.map((item) => item.textContent?.trim())).toEqual(["回复全部", "转发"]);

  await act(async () => menuItems[0].click());
  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 29, replyScope: "all" });
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

  await act(async () => toggleBtn.click());
  const forwardItem = container.querySelectorAll('[role="menuitem"]')[1] as HTMLButtonElement;
  await act(async () => forwardItem.click());
  expect(onOpenHumanCompose).toHaveBeenCalledWith({ mode: "forward", sourceEmailId: 29 });

  await act(async () => toggleBtn.click());
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
  const escEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => {
    document.dispatchEvent(escEvent);
  });
  expect(escEvent.defaultPrevented).toBe(true);
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggleBtn);
});

test("merged split mode disables both main and toggle buttons for spam", async () => {
  const onOpenHumanCompose = vi.fn();
  await renderActions({ mail: { ...mail, triage_state: "spam" }, onOpenHumanCompose, merged: true });
  const mainBtn = container.querySelector(".mail-compose-split__main") as HTMLButtonElement;
  const toggleBtn = container.querySelector(".mail-compose-split__toggle") as HTMLButtonElement;
  expect(mainBtn.disabled).toBe(true);
  expect(toggleBtn.disabled).toBe(true);
  await act(async () => toggleBtn.click());
  expect(container.querySelector('[role="menu"]')).toBeNull();
  expect(onOpenHumanCompose).not.toHaveBeenCalled();
});

test("merged split mode supports ArrowDown open and roving arrow/Home/End menu navigation", async () => {
  const onOpenHumanCompose = vi.fn();
  await renderActions({ onOpenHumanCompose, merged: true });
  const toggleBtn = container.querySelector(".mail-compose-split__toggle") as HTMLButtonElement;

  await act(async () => {
    toggleBtn.focus();
    toggleBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });

  expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
  const menu = container.querySelector('[role="menu"]') as HTMLDivElement;
  const items = Array.from(menu.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
  expect(document.activeElement).toBe(items[0]);

  await act(async () => {
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(items[1]);

  await act(async () => {
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(items[0]);

  await act(async () => {
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(items[1]);

  await act(async () => {
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(items[0]);
});

test("omits unavailable-reason hint and aria-describedby when hideHint is true", async () => {
  await renderActions({
    mail: { id: 0, direction: "inbound", subject: "无 ID 邮件" },
    onOpenHumanCompose: undefined,
    merged: true,
    hideHint: true,
  });
  expect(container.querySelector(".mail-compose-actions__hint")).toBeNull();
  const buttons = Array.from(container.querySelectorAll("button"));
  expect(buttons.length).toBeGreaterThan(0);
  expect(buttons.every((b) => !b.getAttribute("aria-describedby"))).toBe(true);
});
