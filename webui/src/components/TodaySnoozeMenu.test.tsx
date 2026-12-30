import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { TodaySnoozeMenu } from "./TodaySnoozeMenu";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

test("assigns unique date input IDs across multiple instances", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <>
        <TodaySnoozeMenu defaultOpen onSelectSnooze={vi.fn()} />
        <TodaySnoozeMenu defaultOpen onSelectSnooze={vi.fn()} />
      </>,
    );
  });

  const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="date"]'));
  expect(inputs).toHaveLength(2);
  expect(inputs[0].id).not.toBe("");
  expect(inputs[0].id).not.toBe(inputs[1].id);
});

test("ignores 1/2/3 shortcuts during IME composition, supports shortcuts otherwise, and restores focus on Escape", async () => {
  const onSelectSnooze = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<TodaySnoozeMenu onSelectSnooze={onSelectSnooze} />);
  });

  const trigger = container.querySelector<HTMLButtonElement>("button")!;
  await act(async () => {
    trigger.click();
  });
  expect(container.querySelector(".today-snooze-menu")).not.toBeNull();

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", isComposing: true, bubbles: true, cancelable: true }));
  });
  expect(onSelectSnooze).not.toHaveBeenCalled();

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(container.querySelector(".today-snooze-menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  await act(async () => {
    trigger.click();
  });
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true }));
  });
  expect(onSelectSnooze).toHaveBeenCalledTimes(1);
  expect(onSelectSnooze.mock.calls[0]?.[1]).toBe("明天上午提醒");
});

test("compensates for transformed containing-block origin when positioning menu", async () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;
  Object.defineProperty(window, "innerWidth", { value: 960, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 640, configurable: true });

  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-snooze-origin-probe")) {
      return { x: 748, y: 518, left: 748, top: 518, right: 748, bottom: 518, width: 0, height: 0, toJSON: () => ({}) } as DOMRect;
    }
    if (this.tagName === "BUTTON" && this.getAttribute("aria-haspopup") === "menu") {
      return { x: 800, y: 544, left: 800, top: 544, right: 860, bottom: 572, width: 60, height: 28, toJSON: () => ({}) } as DOMRect;
    }
    return { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect;
  });

  try {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<TodaySnoozeMenu defaultOpen onSelectSnooze={vi.fn()} />);
    });

    const menu = container.querySelector<HTMLDivElement>(".today-snooze-menu")!;
    expect(menu).not.toBeNull();
    // trigger.right=860, menuWidth=248 -> targetLeft=612; minus probe.left=748 -> -136px
    // trigger.top=544, gap=6, menuHeight=220 -> targetTop=318 (flips above); minus probe.top=518 -> -200px
    expect(menu.style.position).toBe("fixed");
    expect(menu.style.left).toBe("-136px");
    expect(menu.style.top).toBe("-200px");
    expect(container.querySelector("[data-snooze-origin-probe]")).toBeNull();
  } finally {
    rectSpy.mockRestore();
    Object.defineProperty(window, "innerWidth", { value: originalInnerWidth, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: originalInnerHeight, configurable: true });
  }
});
