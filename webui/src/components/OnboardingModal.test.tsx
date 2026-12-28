import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingModal, ONBOARDING_STORAGE_KEY } from "./OnboardingModal";

try {
  if (!globalThis.localStorage) throw new Error("missing localStorage");
} catch {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, String(value)),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  });
}

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

beforeEach(() => {
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("OnboardingModal", () => {
  it("renders nothing when isOpen is false", async () => {
    await act(async () => {
      root?.render(<OnboardingModal isOpen={false} onClose={vi.fn()} />);
    });
    expect(container?.innerHTML).toBe("");
  });

  it("renders step 1 when opened from user perspective", async () => {
    await act(async () => {
      root?.render(<OnboardingModal isOpen={true} onClose={vi.fn()} />);
    });
    expect(container?.textContent).toContain("小原 Mail 职场办公上手指南");
    expect(container?.textContent).toContain("早晨开工：告别信息轰炸，只看今日必办");
    expect(container?.textContent).toContain("今天要做");
    expect(container?.textContent).toContain("下一步 →");
    expect(container?.textContent).toContain("跳过指南");
  });

  it("offers scheduling on the first step and lets the user defer it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      status: "disabled", has_plan_hint: false, expired: false,
      provider: null, verified_at: null, mailbox_hint: "a***@example.com",
    }))));
    const onClose = vi.fn();
    await act(async () => root?.render(<OnboardingModal isOpen onClose={onClose} />));
    expect(container?.textContent).toContain("设置定时日报");
    const skip = [...container!.querySelectorAll("button")].find((button) => button.textContent === "稍后设置");
    expect(skip).toBeDefined();
    await act(async () => skip!.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe("true");
  });

  it("navigates through user workflow steps with next and prev buttons", async () => {
    await act(async () => {
      root?.render(<OnboardingModal isOpen={true} onClose={vi.fn()} />);
    });

    // Step 1 -> Step 2
    const nextBtn1 = Array.from(container?.querySelectorAll("button") || []).find(
      (b) => b.textContent?.includes("下一步"),
    );
    await act(async () => {
      nextBtn1?.click();
    });
    expect(container?.textContent).toContain("长线跟进：在等对方答复？雷达替你守护");
    expect(container?.textContent).toContain("对方回信，自动拍拍你");

    // Step 2 -> Step 3
    const nextBtn2 = Array.from(container?.querySelectorAll("button") || []).find(
      (b) => b.textContent?.includes("下一步"),
    );
    await act(async () => {
      nextBtn2?.click();
    });
    expect(container?.textContent).toContain("长信速读：像聊天一样顺畅");
    expect(container?.textContent).toContain("交给 AI 提炼核心要点");

    // Step 3 -> Step 4
    const nextBtn3 = Array.from(container?.querySelectorAll("button") || []).find(
      (b) => b.textContent?.includes("下一步"),
    );
    await act(async () => {
      nextBtn3?.click();
    });
    expect(container?.textContent).toContain("从容回复：带齐背景上文，先看预览再发出");
    expect(container?.textContent).toContain("回复自动带齐上下文");

    // Step 4 -> Step 5
    const nextBtn4 = Array.from(container?.querySelectorAll("button") || []).find(
      (b) => b.textContent?.includes("下一步"),
    );
    await act(async () => {
      nextBtn4?.click();
    });
    expect(container?.textContent).toContain("安心保障：商业秘密不出电脑，不搞乱手机邮箱");
    expect(container?.textContent).toContain("数据默认留在你电脑本地");
    expect(container?.textContent).toContain("开启高效办公 →");

    // Step 5 -> Complete
    const completeBtn = Array.from(container?.querySelectorAll("button") || []).find(
      (b) => b.textContent?.includes("开启高效办公"),
    );
    const onClose = vi.fn();
    await act(async () => {
      root?.render(<OnboardingModal isOpen={true} onClose={onClose} />);
    });
    await act(async () => {
      completeBtn?.click();
    });
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe("true");
  });

  it("supports clicking stepper tabs to jump directly to any step", async () => {
    await act(async () => {
      root?.render(<OnboardingModal isOpen={true} onClose={vi.fn()} />);
    });

    const stepTabs = container?.querySelectorAll<HTMLButtonElement>("button[role='tab']");
    expect(stepTabs?.length).toBe(5);

    // Jump directly to step 4 (index 3) - 从容回复
    await act(async () => {
      stepTabs?.[3]?.click();
    });

    expect(container?.textContent).toContain("从容回复：带齐背景上文，先看预览再发出");
    expect(container?.textContent).toContain("04 / 05");
  });

  it("completes and saves to localStorage when clicking skip", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root?.render(<OnboardingModal isOpen={true} onClose={onClose} />);
    });

    const skipBtn = Array.from(container?.querySelectorAll("button") || []).find(
      (b) => b.textContent?.includes("跳过指南"),
    );
    expect(skipBtn).toBeDefined();

    await act(async () => {
      skipBtn?.click();
    });

    expect(onClose).toHaveBeenCalled();
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe("true");
  });

  it("keeps keyboard focus inside the modal and restores the trigger when closed", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open onboarding";
    document.body.appendChild(trigger);
    trigger.focus();

    try {
      await act(async () => {
        root?.render(<OnboardingModal isOpen={true} onClose={vi.fn()} />);
      });
      const focusable = Array.from(container?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      expect(document.activeElement).toBe(first);

      await act(async () => {
        first?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true, shiftKey: true }));
      });
      expect(document.activeElement).toBe(last);

      await act(async () => {
        last?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(first);

      await act(async () => {
        root?.render(<OnboardingModal isOpen={false} onClose={vi.fn()} />);
      });
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it("handles Escape key to close and persist", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root?.render(<OnboardingModal isOpen={true} onClose={onClose} />);
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });

    expect(onClose).toHaveBeenCalled();
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe("true");
  });

  it("stays open when manually triggered in standalone-desktop even if onboarding is already completed", async () => {
    const onClose = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/desktop/runtime") {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              mode: "standalone-desktop",
              onboarding_completed: true,
              requires_onboarding: false,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }),
    );

    await act(async () => {
      root?.render(<OnboardingModal isOpen={true} manualOpen={true} onClose={onClose} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(container?.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
