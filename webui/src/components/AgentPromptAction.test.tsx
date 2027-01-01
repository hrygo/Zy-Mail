import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentPromptAction } from "./AgentPromptAction";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderAction(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
    await Promise.resolve();
  });
}

function button(name: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find((item) => (
    item.getAttribute("aria-label") === name || item.textContent?.trim() === name
  ));
  if (!found) throw new Error(`Button not found: ${name}`);
  return found;
}

async function clickButton(name: string) {
  await act(async () => {
    button(name).click();
    await Promise.resolve();
  });
}

test("copies the default prompt and reports success", async () => {
  await renderAction(<AgentPromptAction prompt="DEFAULT PROMPT" resetKey={7} />);

  await clickButton("交给 Agent");

  expect(writeText).toHaveBeenCalledWith("DEFAULT PROMPT");
  expect(container.textContent).toContain("✓ 已复制");
  expect(container.textContent).toContain("已复制，可直接粘贴给 Agent");
  expect(button("交给 Agent")).toBeDefined();
  expect(container.querySelector('[aria-label="选择 Agent 分析场景"]')).toBeNull();
  expect(container.querySelector('[aria-label="查看提示词"]')).toBeNull();
});

test("keeps copied feedback out of layout flow and preserves the button label width", async () => {
  await renderAction(<AgentPromptAction prompt="DEFAULT PROMPT" resetKey={7} />);

  const copyButton = button("交给 Agent");
  const labelSlot = copyButton.querySelector<HTMLElement>("[data-copy-label]");
  const feedback = container.querySelector<HTMLElement>(".agent-prompt-action__feedback");
  expect(labelSlot?.style.visibility).toBe("visible");
  expect(feedback?.style.position).toBe("absolute");
  expect(feedback?.style.minHeight).toBe("");
  expect(feedback?.querySelector('[role="status"]')).not.toBeNull();
  expect(feedback?.querySelector('[role="alert"]')).not.toBeNull();

  await clickButton("交给 Agent");

  expect(copyButton.querySelector<HTMLElement>("[data-copy-label]")?.style.visibility).toBe("hidden");
  expect(copyButton.querySelector("[data-copy-success]")).not.toBeNull();
  expect(feedback?.style.position).toBe("absolute");
});

test("reports clipboard failure without opening a prompt preview", async () => {
  writeText.mockRejectedValue(new Error("denied"));
  await renderAction(<AgentPromptAction prompt="MANUAL PROMPT" resetKey={7} />);

  await clickButton("交给 Agent");

  expect(document.body.textContent).toContain("复制失败，请重试");
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("reports unavailable clipboard without opening a prompt preview", async () => {
  vi.stubGlobal("navigator", {});
  await renderAction(<AgentPromptAction prompt="MANUAL PROMPT" resetKey={7} />);

  await clickButton("交给 Agent");

  expect(document.body.textContent).toContain("复制失败，请重试");
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("clears copied and preview state when resetKey changes", async () => {
  writeText.mockRejectedValue(new Error("denied"));
  await renderAction(<AgentPromptAction prompt="MAIL 7" resetKey={7} />);
  await clickButton("交给 Agent");
  expect(container.textContent).toContain("复制失败，请重试");

  writeText.mockResolvedValue(undefined);
  await renderAction(<AgentPromptAction prompt="MAIL 8" resetKey={8} />);

  expect(container.textContent).not.toContain("复制失败，请重试");
  expect(container.querySelector('[role="alert"] .agent-prompt-action__toast')).toBeNull();
  expect(document.querySelector("textarea")).toBeNull();
  expect(container.textContent).toContain("交给 Agent");
});

test("ignores a stale clipboard result after resetKey changes", async () => {
  let resolveCopy: (() => void) | undefined;
  writeText.mockReturnValue(new Promise<void>((resolve) => {
    resolveCopy = resolve;
  }));
  await renderAction(<AgentPromptAction prompt="MAIL 7" resetKey={7} />);

  await act(async () => {
    button("交给 Agent").click();
    await Promise.resolve();
  });
  await renderAction(<AgentPromptAction prompt="MAIL 8" resetKey={8} />);
  await act(async () => {
    resolveCopy?.();
    await Promise.resolve();
  });

  expect(container.textContent).not.toContain("✓ 已复制");
  expect(container.textContent).not.toContain("已复制，可直接粘贴给 Agent");
  expect(document.querySelector("textarea")).toBeNull();
});

test("clears an earlier success state while a new copy is pending", async () => {
  await renderAction(<AgentPromptAction prompt="PROMPT" resetKey={7} />);
  await clickButton("交给 Agent");
  expect(container.textContent).toContain("✓ 已复制");

  let resolveCopy: (() => void) | undefined;
  writeText.mockReturnValueOnce(new Promise<void>((resolve) => {
    resolveCopy = resolve;
  }));
  await act(async () => {
    button("交给 Agent").click();
    await Promise.resolve();
  });

  expect(container.textContent).not.toContain("✓ 已复制");
  expect(container.textContent).not.toContain("已复制，可直接粘贴给 Agent");
  await act(async () => {
    resolveCopy?.();
    await Promise.resolve();
  });
});

test("uses warning toast styling, aligns start when requested, and auto-dismisses errors", async () => {
  vi.useFakeTimers();
  writeText.mockRejectedValue(new Error("denied"));
  await renderAction(<AgentPromptAction prompt="FAIL" resetKey={9} align="start" />);

  await clickButton("交给 Agent");
  const feedback = container.querySelector<HTMLElement>(".agent-prompt-action__feedback")!;
  expect(feedback.getAttribute("role")).toBeNull();
  expect(feedback.style.left).toBe("0px");
  expect(feedback.style.right).toBe("");
  expect(feedback.querySelector('[role="status"] .agent-prompt-action__toast')).toBeNull();
  expect(feedback.querySelector('[role="alert"] .agent-prompt-action__toast--warning')).not.toBeNull();

  await act(async () => {
    vi.advanceTimersByTime(2700);
  });
  expect(container.textContent).not.toContain("复制失败，请重试");
});

test("ignores pending handoff resolution after unmount without scheduling a leaked timer", async () => {
  vi.useFakeTimers();
  let resolveCopy: (() => void) | undefined;
  writeText.mockReturnValue(new Promise<void>((resolve) => {
    resolveCopy = resolve;
  }));
  await renderAction(<AgentPromptAction prompt="UNMOUNT" resetKey={10} />);

  await act(async () => {
    button("交给 Agent").click();
    await Promise.resolve();
  });
  await act(async () => {
    root?.unmount();
  });
  await act(async () => {
    resolveCopy?.();
    await Promise.resolve();
  });
  expect(vi.getTimerCount()).toBe(0);
});
