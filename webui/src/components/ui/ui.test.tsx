import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeaderSlotContext } from "../HeaderSlotContext";
import {
  CountText,
  FilterPopover,
  formatCount,
  PageHeaderPortal,
  SideDrawer,
  StatusBadge,
  SubToolbar,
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
