import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPalette, type CommandPaletteProps } from "./CommandPalette";
import { DEFAULT_MAIL_SEARCH_FILTERS } from "../search-state";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function createProps(overrides: Partial<CommandPaletteProps> = {}): CommandPaletteProps {
  return {
    open: true,
    onClose: vi.fn(),
    recentQueries: [
      {
        id: "recent-1",
        query: "合规审计",
        keywordMode: "phrase",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS },
        sort: "relevance",
      },
    ],
    appearanceMode: "system",
    onSubmitSearch: vi.fn(),
    onNewCompose: vi.fn(),
    onOpenPlanToday: vi.fn(),
    onOpenDailyReport: vi.fn(),
    onSyncInbox: vi.fn(),
    onSyncOutbound: vi.fn(),
    onOpenSettings: vi.fn(),
    onToggleSidebar: vi.fn(),
    onOpenHotkeys: vi.fn(),
    onNavigateView: vi.fn(),
    onChangeAppearance: vi.fn(),
    ...overrides,
  };
}

function renderPalette(props: CommandPaletteProps) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  return act(async () => {
    root?.render(<CommandPalette {...props} />);
    await Promise.resolve();
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("CommandPalette", () => {
  it("filters commands by Chinese and English keywords and omits approval/send actions", async () => {
    const props = createProps();
    await renderPalette(props);

    const dialog = container!.querySelector<HTMLDialogElement>('[data-testid="command-palette"]')!;
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(dialog.textContent).not.toContain("同意由 AI 助手发送");
    expect(dialog.textContent).not.toContain("撤回邮件");
    expect(dialog.textContent).toContain("合规审计");

    const input = container!.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    await act(async () => {
      setInputValue(input, "规划");
    });
    expect(dialog.textContent).toContain("规划今天");
    expect(dialog.textContent).toContain("搜索邮件「规划」");

    await act(async () => {
      setInputValue(input, "dark");
    });
    expect(dialog.textContent).toContain("外观：深色模式");
  });

  it("supports arrow navigation, Enter execution, and dynamic mail search submit", async () => {
    const props = createProps();
    await renderPalette(props);
    const input = container!.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;

    await act(async () => {
      setInputValue(input, "规划");
    });
    // index 0 is dynamic search, index 1 is 规划今天
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(props.onOpenPlanToday).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      setInputValue(input, "季度复盘");
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(props.onSubmitSearch).toHaveBeenCalledWith("季度复盘");
  });

  it("guards IME composition and clears query on first Escape before closing", async () => {
    const props = createProps();
    await renderPalette(props);
    const input = container!.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;

    await act(async () => {
      setInputValue(input, "同步");
    });

    const imeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(imeEnter, "keyCode", { value: 229 });
    await act(async () => {
      input.dispatchEvent(imeEnter);
    });
    expect(props.onSubmitSearch).not.toHaveBeenCalled();

    // First Escape clears input instead of closing
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe("");
    expect(props.onClose).not.toHaveBeenCalled();

    // Second Escape closes palette
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("switches appearance mode directly from the palette", async () => {
    const props = createProps({ appearanceMode: "light" });
    await renderPalette(props);
    const darkOption = container!.querySelector<HTMLButtonElement>('[data-command-id="appearance-dark"]')!;
    expect(container!.querySelector('[data-command-id="appearance-light"]')?.textContent).toContain("当前");
    await act(async () => {
      darkOption.click();
    });
    expect(props.onChangeAppearance).toHaveBeenCalledWith("dark");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("routes settings sections through unified onOpenSettings without legacy standalone views", async () => {
    const props = createProps();
    await renderPalette(props);
    expect(container!.querySelector('[data-command-id="view-status"]')).toBeNull();
    expect(container!.querySelector('[data-command-id="view-rules"]')).toBeNull();
    expect(container!.querySelector('[data-command-id="view-protected"]')).toBeNull();

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-command-id="settings-account"]')?.click();
    });
    expect(props.onOpenSettings).toHaveBeenCalledWith("account");
    expect(props.onNavigateView).not.toHaveBeenCalled();

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-command-id="settings-protected"]')?.click();
    });
    expect(props.onOpenSettings).toHaveBeenCalledWith("rules", { rulesTab: "protected" });
  });

  it("shows live inline matching emails, exposes ⇧⌘R on sync outbound, and opens selected email", async () => {
    vi.useFakeTimers();
    try {
      const searchEmails = vi.fn().mockResolvedValue([
        {
          id: 42,
          subject: "合规审计进度确认",
          from_name: "李敏",
          from_addr: "limin@example.com",
          date: "2026-12-30T10:00:00+08:00",
          direction: "inbound",
        },
      ]);
      const onSelectEmail = vi.fn();
      const props = createProps({ searchEmails, onSelectEmail });
      await renderPalette(props);

      expect(container!.querySelector('[data-command-id="action-sync-outbound"]')?.textContent).toContain("⇧⌘R");

      const input = container!.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
      await act(async () => {
        setInputValue(input, "合规");
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
        await Promise.resolve();
      });

      expect(searchEmails).toHaveBeenCalledTimes(1);
      const emailItem = container!.querySelector<HTMLButtonElement>('[data-command-id="email-42"]');
      expect(emailItem).not.toBeNull();
      expect(emailItem?.textContent).toContain("合规审计进度确认");
      expect(emailItem?.textContent).toContain("李敏");

      await act(async () => {
        emailItem?.click();
      });
      expect(onSelectEmail).toHaveBeenCalledWith(42);
      expect(props.onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders quick reply (R) only when an active mail handler is provided and exposes onboarding guide", async () => {
    const propsWithoutReply = createProps({ onOpenOnboarding: vi.fn() });
    await renderPalette(propsWithoutReply);
    expect(container!.querySelector('[data-command-id="action-quick-reply"]')).toBeNull();
    const onboardingOption = container!.querySelector<HTMLButtonElement>('[data-command-id="action-onboarding"]');
    expect(onboardingOption?.textContent).toContain("打开上手指南");
    await act(async () => {
      onboardingOption?.click();
    });
    expect(propsWithoutReply.onOpenOnboarding).toHaveBeenCalledTimes(1);
    expect(propsWithoutReply.onClose).toHaveBeenCalledTimes(1);

    await act(async () => root?.unmount());
    container?.remove();

    const onQuickReplyCurrent = vi.fn();
    const propsWithReply = createProps({ onQuickReplyCurrent });
    await renderPalette(propsWithReply);
    const replyOption = container!.querySelector<HTMLButtonElement>('[data-command-id="action-quick-reply"]');
    expect(replyOption?.textContent).toContain("快速回复当前邮件");
    expect(replyOption?.textContent).toContain("R");
    await act(async () => {
      replyOption?.click();
    });
    expect(onQuickReplyCurrent).toHaveBeenCalledTimes(1);
    expect(propsWithReply.onClose).toHaveBeenCalledTimes(1);
  });
});
