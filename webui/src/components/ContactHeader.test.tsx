import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ContactHeader, parseContactString } from "./ContactHeader";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderHeader(props: React.ComponentProps<typeof ContactHeader>) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ContactHeader {...props} />);
  });
  return container;
}

describe("parseContactString", () => {
  test("keeps a bare email address intact", () => {
    expect(parseContactString("alice@example.com")[0]).toMatchObject({
      name: "alice",
      email: "alice@example.com",
    });
  });

  test("parses a display name and email address", () => {
    expect(parseContactString("Alice <alice@example.com>")[0]).toMatchObject({
      name: "Alice",
      email: "alice@example.com",
    });
  });
});

describe("ContactHeader interactions and accessibility", () => {
  test("keeps expanded drawer open on interior click, exposes full chip labels, and copies without collapsing", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const el = await renderHeader({
      fromName: "发件人甲",
      fromAddr: "sender@example.com",
      toListRaw: JSON.stringify(["张三 <zhangsan@example.com>"]),
      ccListRaw: JSON.stringify(["李四 <lisi@example.com>"]),
      dateStr: "2027-01-01T09:00:00+08:00",
    });

    const liveRegion = el.querySelector('[role="status"][aria-live="polite"]');
    expect(liveRegion).not.toBeNull();
    expect(el.querySelector(".contact-header-avatar")?.getAttribute("aria-hidden")).toBe("true");

    const toggle = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.hasAttribute("aria-expanded"))!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const drawer = el.querySelector<HTMLElement>(".contact-header-drawer")!;
    expect(drawer).not.toBeNull();
    await act(async () => drawer.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const chips = Array.from(drawer.querySelectorAll<HTMLButtonElement>(".contact-header-recipient-chip"));
    expect(chips).toHaveLength(2);
    expect(chips[0]?.getAttribute("aria-label")).toBe("复制收件人 张三 的邮箱 zhangsan@example.com");
    expect(chips[1]?.getAttribute("aria-label")).toBe("复制抄送人 李四 的邮箱 lisi@example.com");

    await act(async () => {
      chips[0]?.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("zhangsan@example.com");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(liveRegion?.textContent).toContain("已复制: zhangsan@example.com");

    const toast = el.querySelector<HTMLElement>(".contact-header-toast")!;
    await act(async () => toast.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const copyAllBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent?.includes("复制全员"))!;
    await act(async () => {
      copyAllBtn.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenLastCalledWith("sender@example.com, zhangsan@example.com, lisi@example.com");
    expect(liveRegion?.textContent).toContain("已复制全员邮箱地址");
  });

  test("omits sender copy pill when email is empty and handles clipboard rejection gracefully", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const el = await renderHeader({
      fromName: "系统通知",
      fromAddr: "",
      toListRaw: "Alice <alice@example.com>",
    });

    expect(el.querySelector(".contact-header-email-pill")).toBeNull();
    const copyAllBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent?.includes("复制全员"))!;
    await act(async () => {
      copyAllBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const toast = el.querySelector<HTMLElement>(".contact-header-toast--warning");
    expect(toast).not.toBeNull();
    expect(el.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain("复制失败，请手动复制");
  });

  test("copies sender via button pill without toggling drawer, manages timers safely, and disables copy-all when empty", async () => {
    vi.useFakeTimers();
    let resolveFirst: (() => void) | undefined;
    let rejectFirst: ((err: Error) => void) | undefined;
    const writeText = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
        resolveFirst = resolve;
        rejectFirst = reject;
      }))
      .mockResolvedValueOnce(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const el = await renderHeader({
      fromName: "林致远",
      fromAddr: "lin@example.com",
      toListRaw: JSON.stringify(["周明月 <zhou@example.com>"]),
    });

    const toggle = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.hasAttribute("aria-expanded"))!;
    const senderPill = el.querySelector<HTMLButtonElement>(".contact-header-email-pill")!;
    expect(senderPill.tagName).toBe("BUTTON");
    expect(senderPill.getAttribute("aria-label")).toContain("lin@example.com");

    // Clicking sender pill triggers first (slow) copy without toggling drawer.
    await act(async () => senderPill.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(writeText).toHaveBeenCalledWith("lin@example.com");

    // Rapid second copy succeeds immediately; stale rejection from first must not overwrite it.
    const copyAllBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent?.includes("复制全员"))!;
    await act(async () => {
      copyAllBtn.click();
      await Promise.resolve();
    });
    expect(el.querySelector(".contact-header-toast")?.textContent).toContain("已复制全员邮箱地址");
    expect(el.querySelector(".contact-header-toast--warning")).toBeNull();

    await act(async () => {
      rejectFirst?.(new Error("stale failure"));
      resolveFirst?.();
      await Promise.resolve();
    });
    expect(el.querySelector(".contact-header-toast")?.textContent).toContain("已复制全员邮箱地址");

    // Auto-dismisses after 2200ms.
    await act(async () => {
      vi.advanceTimersByTime(2201);
    });
    expect(el.querySelector(".contact-header-toast")).toBeNull();

    // Unmount with zero emails disables copy-all.
    await act(async () => root?.unmount());
    container?.remove();
    const emptyEl = await renderHeader({ fromName: "无地址发件人", fromAddr: "" });
    const emptyCopyAll = Array.from(emptyEl.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent?.includes("复制全员"))!;
    expect(emptyCopyAll.disabled).toBe(true);
  });

  test("keeps toast region out of flow, guards unmount during pending copy, and handles missing or throwing clipboard", async () => {
    vi.useFakeTimers();
    let resolvePending: (() => void) | undefined;
    let rejectPending: ((err: Error) => void) | undefined;
    const pendingWrite = vi.fn(() => new Promise<void>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    }));
    vi.stubGlobal("navigator", { clipboard: { writeText: pendingWrite } });

    const el = await renderHeader({
      fromName: "林致远",
      fromAddr: "lin@example.com",
    });
    expect(el.querySelector(".contact-header-toast-region[role='status'][aria-live='polite']")).not.toBeNull();
    const senderPill = el.querySelector<HTMLButtonElement>(".contact-header-email-pill")!;
    await act(async () => senderPill.click());

    // Unmount while clipboard promise is still pending; settling afterwards must not leak timers or throw.
    await act(async () => root?.unmount());
    container?.remove();
    await act(async () => {
      resolvePending?.();
      rejectPending?.(new Error("late failure"));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(0);

    // Missing navigator.clipboard shows warning toast.
    vi.stubGlobal("navigator", {});
    const noClipEl = await renderHeader({ fromName: "林致远", fromAddr: "lin@example.com" });
    await act(async () => {
      noClipEl.querySelector<HTMLButtonElement>(".contact-header-email-pill")!.click();
      await Promise.resolve();
    });
    expect(noClipEl.querySelector(".contact-header-toast--warning")?.textContent).toContain("复制失败，请手动复制");

    // Synchronous throw from clipboard.writeText shows warning toast.
    await act(async () => root?.unmount());
    container?.remove();
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: () => {
          throw new Error("sync failure");
        },
      },
    });
    const throwEl = await renderHeader({ fromName: "林致远", fromAddr: "lin@example.com" });
    await act(async () => {
      throwEl.querySelector<HTMLButtonElement>(".contact-header-email-pill")!.click();
      await Promise.resolve();
    });
    expect(throwEl.querySelector(".contact-header-toast--warning")?.textContent).toContain("复制失败，请手动复制");
  });

  test("places recipient toggle inline in sender row and labels CC-only emails clearly", async () => {
    const el = await renderHeader({
      fromName: "王明",
      fromAddr: "wang@example.com",
      toListRaw: "[]",
      ccListRaw: JSON.stringify(["李四 <lisi@example.com>", "王五 <wangwu@example.com>"]),
    });
    const senderRow = el.querySelector(".contact-header-sender-row");
    expect(senderRow?.querySelector(".contact-header-sep")).not.toBeNull();
    const toggle = senderRow?.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(toggle).not.toBeNull();
    expect(toggle?.querySelector(".contact-header-recipient-summary")?.textContent).toBe("抄送 李四");
    expect(toggle?.querySelector(".contact-header-recipient-count")?.textContent).toBe(" 等 2 人");
    expect(el.querySelector(".contact-header-meta button[aria-expanded]")).toBeNull();
  });
});
