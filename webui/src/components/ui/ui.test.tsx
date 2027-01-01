import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { HeaderSlotContext } from "../HeaderSlotContext";
import {
  Button,
  Callout,
  CountText,
  EmptyState,
  FilterPopover,
  formatCount,
  Kbd,
  PageHeaderPortal,
  SideDrawer,
  StatusBadge,
  SubToolbar,
  Switch,
  type ButtonSize,
  type ButtonVariant,
  type CountUnit,
  type StatusTone,
} from "./index";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("StatusBadge", () => {
  it("renders every semantic tone with its visible label", async () => {
    const tones: StatusTone[] = ["neutral", "info", "success", "warning", "danger"];
    await act(async () => {
      root.render(
        <div>
          {tones.map((tone) => (
            <StatusBadge key={tone} tone={tone} title={`提示-${tone}`}>
              状态-{tone}
            </StatusBadge>
          ))}
        </div>,
      );
    });

    for (const tone of tones) {
      const badge = container.querySelector<HTMLElement>(`.zy-badge--${tone}[data-tone="${tone}"]`);
      expect(badge?.textContent).toBe(`状态-${tone}`);
      expect(badge?.getAttribute("title")).toBe(`提示-${tone}`);
    }
  });
});

describe("CountText", () => {
  it("renders scope + value + unit across all supported units", async () => {
    const cases: Array<[CountUnit, string]> = [
      ["work", "项工作"],
      ["action_item", "条待办"],
      ["email", "封邮件"],
      ["knowledge_entry", "条知识"],
      ["update_job", "次更新"],
      ["draft", "封草稿"],
    ];

    await act(async () => {
      root.render(
        <div>
          {cases.map(([unit], idx) => (
            <CountText key={unit} value={idx + 1} unit={unit} scope="matching-query" />
          ))}
        </div>,
      );
    });

    const nodes = Array.from(container.querySelectorAll(".zy-count"));
    expect(nodes).toHaveLength(cases.length);
    cases.forEach(([, label], idx) => {
      expect(nodes[idx]?.textContent).toBe(`当前查询 ${idx + 1} ${label}`);
      expect(nodes[idx]?.getAttribute("data-scope")).toBe("matching-query");
    });
  });

  it("renders unknown counts explicitly instead of coercing null or NaN to zero", async () => {
    expect(formatCount(null, "draft")).toBe("数量未知");
    expect(formatCount(undefined, "work")).toBe("数量未知");
    expect(formatCount(Number.NaN, "email")).toBe("数量未知");

    await act(async () => {
      root.render(
        <div>
          <CountText value={null} unit="draft" scope="loaded" />
          <CountText value={5} unit="draft" scope="all-local" />
        </div>,
      );
    });

    const nodes = Array.from(container.querySelectorAll(".zy-count"));
    expect(nodes[0]?.textContent).toBe("已加载 数量未知");
    expect(nodes[1]?.textContent).toBe("全部 5 封草稿");
  });
});

describe("PageHeaderPortal", () => {
  it("portals leading and trailing nodes into HeaderSlotContext slots when mounted", async () => {
    const leadingSlot = document.createElement("div");
    const trailingSlot = document.createElement("div");
    container.append(leadingSlot, trailingSlot);

    await act(async () => {
      root.render(
        <HeaderSlotContext.Provider value={{ leadingEl: leadingSlot, trailingEl: trailingSlot }}>
          <PageHeaderPortal
            leading={<span data-testid="portal-leading">页面标题</span>}
            trailing={<button type="button" data-testid="portal-trailing">新建</button>}
          />
        </HeaderSlotContext.Provider>,
      );
    });

    expect(leadingSlot.querySelector('[data-testid="portal-leading"]')?.textContent).toBe("页面标题");
    expect(trailingSlot.querySelector('[data-testid="portal-trailing"]')?.textContent).toBe("新建");
    expect(container.querySelector('[data-testid="page-header-fallback"]')).toBeNull();
  });

  it("renders inline fallback bar when HeaderSlotContext has no slots", async () => {
    await act(async () => {
      root.render(
        <PageHeaderPortal
          leading={<span>独立测试标题</span>}
          trailing={<button type="button">操作</button>}
        />,
      );
    });

    const fallback = container.querySelector('[data-testid="page-header-fallback"]');
    expect(fallback).not.toBeNull();
    expect(fallback?.textContent).toContain("独立测试标题");
    expect(fallback?.textContent).toContain("操作");
  });
});

describe("SubToolbar", () => {
  it("renders leading and trailing slots normally and replaces them with batchBar when active", async () => {
    await act(async () => {
      root.render(
        <SubToolbar
          leading={<span>筛选组</span>}
          trailing={<span>分页</span>}
        />,
      );
    });

    expect(container.querySelector(".zy-subtoolbar")?.textContent).toContain("筛选组");
    expect(container.querySelector(".zy-subtoolbar")?.textContent).toContain("分页");
    expect(container.querySelector(".zy-subtoolbar__batch")).toBeNull();

    await act(async () => {
      root.render(
        <SubToolbar
          leading={<span>筛选组</span>}
          trailing={<span>分页</span>}
          batchBar={<div>已选 3 项</div>}
        />,
      );
    });

    expect(container.querySelector(".zy-subtoolbar__batch")?.textContent).toBe("已选 3 项");
    expect(container.querySelector(".zy-subtoolbar__leading")).toBeNull();
  });
});

describe("FilterPopover", () => {
  it("opens panel, shows active count badge and reset button, and closes on Escape restoring focus", async () => {
    const onResetAll = vi.fn();

    await act(async () => {
      root.render(
        <FilterPopover activeCount={2} onResetAll={onResetAll}>
          <div>筛选选项</div>
        </FilterPopover>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(".zy-filter-popover__trigger");
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-label")).toBe("筛选（已启用 2 项）");
    expect(container.querySelector(".zy-filter-popover__badge")?.textContent).toBe("2");

    await act(async () => {
      trigger?.click();
    });

    expect(container.querySelector(".zy-filter-popover__panel")).not.toBeNull();
    const clearBtn = container.querySelector<HTMLButtonElement>(".zy-filter-popover__clear");
    expect(clearBtn).not.toBeNull();

    await act(async () => {
      clearBtn?.click();
    });
    expect(onResetAll).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".zy-filter-popover__panel")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("SideDrawer", () => {
  it("opens as a modal dialog with Tab focus trap, closes on Escape/backdrop, and restores focus", async () => {
    const onClose = vi.fn();
    const opener = document.createElement("button");
    opener.textContent = "打开抽屉";
    document.body.append(opener);
    opener.focus();

    await act(async () => {
      root.render(
        <SideDrawer open title="邮件预览" subtitle="来自发件人" width="wide" onClose={onClose}>
          <div>
            正文内容
            <button type="button" data-testid="drawer-primary-action">主要操作</button>
          </div>
        </SideDrawer>,
      );
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][data-drawer-width="wide"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.textContent).toContain("邮件预览");
    expect(dialog?.textContent).toContain("正文内容");

    const closeBtn = dialog?.querySelector<HTMLButtonElement>('button[aria-label="关闭抽屉"]');
    const primaryBtn = dialog?.querySelector<HTMLButtonElement>('[data-testid="drawer-primary-action"]');
    expect(closeBtn).not.toBeNull();
    expect(primaryBtn).not.toBeNull();

    // Shift+Tab from the first focusable element wraps to the last focusable element.
    closeBtn?.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(primaryBtn);

    // Tab from the last focusable element wraps back to the first focusable element.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(closeBtn);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const backdrop = document.querySelector<HTMLElement>('[data-testid="side-drawer-backdrop"]');
    await act(async () => {
      backdrop?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.render(
        <SideDrawer open={false} title="邮件预览" onClose={onClose}>
          <div>正文内容</div>
        </SideDrawer>,
      );
    });

    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

describe("Button", () => {
  it("defaults to type='button', forwards ref, and maps every variant and size token class", async () => {
    const variants: ButtonVariant[] = [
      "primary",
      "secondary",
      "ghost",
      "danger",
      "tint-blue",
      "tint-green",
      "tint-amber",
      "tint-rose",
    ];
    const sizes: ButtonSize[] = ["xs", "sm", "md", "lg"];
    const ref = createRef<HTMLButtonElement>();

    await act(async () => {
      root.render(
        <div>
          <Button ref={ref} iconOnly pill>图标</Button>
          {variants.map((variant) => (
            <Button key={variant} variant={variant} size="md">
              {variant}
            </Button>
          ))}
          {sizes.map((size) => (
            <Button key={size} size={size}>
              {size}
            </Button>
          ))}
        </div>,
      );
    });

    expect(ref.current).toBeInstanceOf(HTMLButtonElement);
    expect(ref.current?.getAttribute("type")).toBe("button");
    expect(ref.current?.className).toBe("btn btn-sm btn-secondary btn-icon btn-pill");

    for (const variant of variants) {
      const btn = [...container.querySelectorAll("button")].find((el) => el.textContent === variant);
      expect(btn?.className).toContain(`btn-${variant}`);
      expect(btn?.className).toContain("btn-md");
    }
    for (const size of sizes) {
      const btn = [...container.querySelectorAll("button")].find((el) => el.textContent === size);
      expect(btn?.className).toContain(`btn-${size}`);
    }
  });

  it("handles loading and focusableDisabled without firing click handlers", async () => {
    const onNativeClick = vi.fn();
    const onFocusableClick = vi.fn();

    await act(async () => {
      root.render(
        <div>
          <Button data-testid="btn-loading-native" loading onClick={onNativeClick}>
            保存中…
          </Button>
          <Button
            data-testid="btn-loading-focusable"
            loading
            focusableDisabled
            onClick={onFocusableClick}
          >
            检查中…
          </Button>
        </div>,
      );
    });

    const nativeBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-loading-native"]')!;
    const focusableBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-loading-focusable"]')!;

    expect(nativeBtn.disabled).toBe(true);
    expect(nativeBtn.getAttribute("aria-busy")).toBe("true");
    expect(focusableBtn.disabled).toBe(false);
    expect(focusableBtn.getAttribute("aria-disabled")).toBe("true");
    expect(focusableBtn.getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      nativeBtn.click();
      focusableBtn.click();
    });

    expect(onNativeClick).not.toHaveBeenCalled();
    expect(onFocusableClick).not.toHaveBeenCalled();
  });
});

describe("StatusBadge sizing and shape", () => {
  it("supports xs/sm/md sizes, rounded/pill shapes, defaults, and className merge", async () => {
    await act(async () => {
      root.render(
        <div>
          <StatusBadge className="custom-badge">默认</StatusBadge>
          <StatusBadge tone="info" size="xs" shape="pill">已就绪</StatusBadge>
          <StatusBadge tone="warning" size="sm" shape="rounded">待核验</StatusBadge>
          <StatusBadge tone="danger" size="md" shape="pill">异常</StatusBadge>
        </div>,
      );
    });

    expect(container.querySelector(".zy-badge.zy-badge--neutral.custom-badge")?.textContent).toBe("默认");
    expect(container.querySelector(".zy-badge--xs.zy-badge--pill.zy-badge--info")?.textContent).toBe("已就绪");
    expect(container.querySelector(".zy-badge--md.zy-badge--pill.zy-badge--danger")?.textContent).toBe("异常");
    const rounded = container.querySelector(".zy-badge--sm.zy-badge--warning")!;
    expect(rounded.classList.contains("zy-badge--pill")).toBe(false);
    expect(rounded.textContent).toBe("待核验");
    await act(async () => {
      root.render(
        <StatusBadge tone="danger" size="md" shape="pill" data-testid="forwarded-badge" aria-label="错误状态">
          异常
        </StatusBadge>,
      );
    });
    const forwarded = container.querySelector('[data-testid="forwarded-badge"]')!;
    expect(forwarded.classList.contains("zy-badge--md")).toBe(true);
    expect(forwarded.getAttribute("aria-label")).toBe("错误状态");
    expect(forwarded.textContent).toBe("异常");
  });
});

describe("Switch", () => {
  it("toggles via click and label click when enabled", async () => {
    const seenChecked: boolean[] = [];
    const onChange = vi.fn((event: React.ChangeEvent<HTMLInputElement>) => {
      seenChecked.push(event.target.checked);
    });
    await act(async () => {
      root.render(
        <label>
          自动同步
          <Switch data-testid="enabled-switch" checked={false} onChange={onChange} />
        </label>,
      );
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="enabled-switch"]')!;
    const label = container.querySelector<HTMLLabelElement>("label")!;
    expect(input.checked).toBe(false);
    await act(async () => {
      input.click();
    });
    await act(async () => {
      label.click();
    });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(seenChecked).toEqual([true, true]);
  });

  it("renders a native checkbox with role='switch', forwards ref/style to wrapper, and respects disabled", async () => {
    const ref = createRef<HTMLInputElement>();
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        <label>
          启用提醒
          <Switch
            ref={ref}
            data-testid="zy-switch-control"
            checked={true}
            disabled
            style={{ marginInlineStart: "8px" }}
            wrapperClassName="custom-wrap"
            className="custom-input"
            onChange={onChange}
          />
        </label>,
      );
    });

    const input = container.querySelector<HTMLInputElement>('[data-testid="zy-switch-control"]')!;
    const wrapper = input.closest<HTMLElement>(".zy-switch.custom-wrap")!;
    expect(ref.current).toBe(input);
    expect(input.type).toBe("checkbox");
    expect(input.getAttribute("role")).toBe("switch");
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(true);
    expect(input.className).toBe("zy-switch__input custom-input");
    expect(wrapper.style.marginInlineStart).toBe("8px");
    expect(input.style.marginInlineStart).toBe("");
    expect(container.querySelector(".zy-switch__track")?.getAttribute("aria-hidden")).toBe("true");

    await act(async () => {
      input.click();
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("Kbd", () => {
  it("renders semantic <kbd> with defaults, size/variant classes, and className merge", async () => {
    await act(async () => {
      root.render(
        <div>
          <Kbd className="extra-kbd" title="命令面板">⌘K</Kbd>
          <Kbd size="sm" variant="inverted">⌘↵</Kbd>
        </div>,
      );
    });

    const kbds = Array.from(container.querySelectorAll("kbd"));
    expect(kbds).toHaveLength(2);
    expect(kbds[0]?.className).toBe("zy-kbd zy-kbd--md extra-kbd");
    expect(kbds[0]?.getAttribute("title")).toBe("命令面板");
    expect(kbds[0]?.textContent).toBe("⌘K");
    expect(kbds[1]?.className).toBe("zy-kbd zy-kbd--sm zy-kbd--inverted");
    expect(kbds[1]?.textContent).toBe("⌘↵");
  });
});

describe("EmptyState", () => {
  it("renders optional slots when provided and omits empty wrappers otherwise", async () => {
    await act(async () => {
      root.render(
        <div>
          <EmptyState
            variant="compact"
            icon={<span>空</span>}
            title="暂无记录"
            description="稍后刷新重试"
            action={<Button size="xs">刷新</Button>}
          />
          <EmptyState title="仅标题" variant="inline" role="status" />
        </div>,
      );
    });

    const compact = container.querySelector(".zy-empty-state.zy-empty-state--compact")!;
    expect(compact.querySelector(".zy-empty-state__icon")?.getAttribute("aria-hidden")).toBe("true");
    expect(compact.querySelector(".zy-empty-state__title")?.textContent).toBe("暂无记录");
    expect(compact.querySelector(".zy-empty-state__description")?.textContent).toBe("稍后刷新重试");
    expect(compact.querySelector(".zy-empty-state__actions button")?.textContent).toBe("刷新");

    const inline = container.querySelector(".zy-empty-state.zy-empty-state--inline")!;
    expect(inline.getAttribute("role")).toBe("status");
    expect(inline.querySelector(".zy-empty-state__icon")).toBeNull();
    expect(inline.querySelector(".zy-empty-state__description")).toBeNull();
    expect(inline.querySelector(".zy-empty-state__actions")).toBeNull();
  });
});

describe("Callout", () => {
  it("maps live='assertive'/'polite' to ARIA roles without redundant aria-live and defaults cleanly", async () => {
    await act(async () => {
      root.render(
        <div>
          <Callout>默认提示</Callout>
          <Callout tone="warning" live="polite">柔和提示</Callout>
          <Callout
            tone="danger"
            live="assertive"
            compact
            icon={<span>!</span>}
            title="保存失败"
            action={<Button size="xs" variant="secondary">重试</Button>}
          >
            请检查网络连接后重试。
          </Callout>
        </div>,
      );
    });

    const [defaultCallout, politeCallout, alertCallout] = Array.from(container.querySelectorAll(".zy-callout"));
    expect(defaultCallout?.getAttribute("data-tone")).toBe("info");
    expect(defaultCallout?.getAttribute("role")).toBeNull();
    expect(defaultCallout?.getAttribute("aria-live")).toBeNull();

    expect(politeCallout?.getAttribute("role")).toBe("status");
    expect(politeCallout?.getAttribute("aria-live")).toBeNull();

    expect(alertCallout?.classList.contains("zy-callout--compact")).toBe(true);
    expect(alertCallout?.getAttribute("role")).toBe("alert");
    expect(alertCallout?.getAttribute("aria-live")).toBeNull();
    expect(alertCallout?.querySelector(".zy-callout__icon")?.getAttribute("aria-hidden")).toBe("true");
    expect(alertCallout?.querySelector(".zy-callout__title")?.textContent).toBe("保存失败");
    expect(alertCallout?.querySelector(".zy-callout__content")?.textContent).toBe("请检查网络连接后重试。");
    expect(alertCallout?.querySelector(".zy-callout__action button")?.textContent).toBe("重试");
  });
});
