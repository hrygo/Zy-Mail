import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import packageJson from "../../../package.json";
import { Header } from "./Header";
import { Sidebar } from "./Sidebar";

const baseSidebarProps = {
  view: "today" as const,
  folder: "inbound" as const,
  dashboard: null,
  onNavigateToday: () => {},
  onNavigateMail: () => {},
  onNavigateCompose: () => {},
  onNavigateMailDrafts: () => {},
  onNavigateActions: () => {},
  onNavigatePriorityRules: () => {},
  onNavigateProtectedRecipients: () => {},
  onNavigateJobs: () => {},
  onNavigateWorkspace: () => {},
};

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe("Header", () => {
  it("renders the global mail search slot without moving system actions into it", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Header
          health={null}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenJobs={() => {}}
          syncRunning={false}
          search={{
            value: "",
            recentQueries: [],
            onChange: () => {},
            onSubmit: () => {},
          }}
        />
      );
    });

    expect(container.querySelector('[role="search"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="全局邮件搜索"]')).not.toBeNull();
    expect(container.querySelector('[role="search"]')?.querySelector(".sync-popover")).toBeNull();
  });

  it("shows the current application version beside the brand in sidebar topbar", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={null}
          error={null}
          syncRunning={false}
        />
      );
    });

    const versionBadge = container.querySelector(".brand-banner-silver__version");
    expect(versionBadge?.textContent).toBe(`v${packageJson.version}`);
    expect(versionBadge?.getAttribute("aria-label")).toBe(`版本 v${packageJson.version}`);
  });

  it("keeps service health, sync popover, and jobs log out of the top header", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Header
          health={null}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenJobs={() => {}}
          syncRunning={false}
        />
      );
    });

    const header = container.querySelector("header");
    expect(header?.classList.contains("zymail-header")).toBe(true);
    expect(header?.getAttribute("style")).toBeNull();
    expect(header?.querySelector(".zymail-health-pill")).toBeNull();
    expect(header?.querySelector('button[title="点击查看收发同步详情"]')).toBeNull();
    expect(header?.querySelector(".zymail-header__btn--jobs")).toBeNull();
  });

  it("uses the displayed version as the permanent software update button", async () => {
    const onOpenStatus = vi.fn();
    const onOpenUpdate = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={{}}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenStatus={onOpenStatus}
          onOpenUpdate={onOpenUpdate}
          syncRunning={false}
          updateBadge={{ kind: "available", version: "1.20.0", attentionId: "candidate" }}
        />
      );
    });

    const banner = container.querySelector<HTMLElement>(".brand-banner-silver");
    const versionButton = container.querySelector<HTMLButtonElement>(".brand-banner-silver button#software-update-trigger");
    expect(banner?.dataset.updateState).toBe("available");
    expect(banner?.dataset.updateOpen).toBeUndefined();
    expect(versionButton?.dataset.open).toBeUndefined();
    expect(versionButton?.getAttribute("aria-expanded")).toBe("false");
    expect(versionButton?.textContent).toContain(`v${packageJson.version}`);
    expect(versionButton?.textContent).toContain("有新版");
    expect(versionButton?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(versionButton?.getAttribute("aria-label")).toContain("有新版本 v1.20.0");
    await act(async () => versionButton?.click());
    expect(onOpenUpdate).toHaveBeenCalledTimes(1);
    expect(onOpenStatus).not.toHaveBeenCalled();

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={null}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenStatus={onOpenStatus}
          onOpenUpdate={onOpenUpdate}
          syncRunning={false}
          updateBadge={{ kind: "checking" }}
          updateOpen={true}
        />
      );
    });
    expect(banner?.dataset.updateState).toBe("checking");
    expect(banner?.dataset.updateOpen).toBe("true");
    expect(versionButton?.dataset.updateState).toBe("checking");
    expect(versionButton?.dataset.open).toBe("true");
    expect(versionButton?.getAttribute("aria-expanded")).toBe("true");
    expect(versionButton?.textContent).toContain("检查中");
    expect(versionButton?.getAttribute("aria-label")).toContain("正在检查更新");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={null}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenStatus={onOpenStatus}
          onOpenUpdate={onOpenUpdate}
          syncRunning={false}
          updateBadge={{ kind: "running", version: "1.20.0", statusLabel: "下载 40%", progressPercent: 40 }}
        />
      );
    });
    expect(container.querySelector("#software-update-trigger")).toBe(versionButton);
    expect(versionButton?.textContent).toContain("下载 40%");
    expect(versionButton?.getAttribute("aria-label")).toContain("更新中 v1.20.0");
    const progressBar = versionButton?.querySelector<HTMLProgressElement>(".version-update-trigger__progress");
    expect(progressBar?.value).toBe(40);
    expect(progressBar?.max).toBe(100);

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={null}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenStatus={onOpenStatus}
          onOpenUpdate={onOpenUpdate}
          syncRunning={false}
          updateBadge={{ kind: "resumable", version: "1.20.0" }}
        />
      );
    });
    expect(versionButton?.textContent).toContain("待继续");
    expect(versionButton?.getAttribute("aria-label")).toContain("待继续 v1.20.0");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={null}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenStatus={onOpenStatus}
          onOpenUpdate={onOpenUpdate}
          syncRunning={false}
          updateBadge={{ kind: "ready", version: "1.20.0" }}
        />
      );
    });
    expect(versionButton?.textContent).toContain("待刷新");
    expect(versionButton?.getAttribute("aria-label")).toContain("待刷新 v1.20.0");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={null}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenStatus={onOpenStatus}
          onOpenUpdate={onOpenUpdate}
          syncRunning={false}
          updateBadge={{ kind: "migration", version: "1.20.0" }}
        />
      );
    });
    expect(versionButton?.dataset.updateState).toBe("migration");
    expect(versionButton?.textContent).toContain("待迁移");
    expect(versionButton?.getAttribute("aria-label")).toContain("目标版本待迁移 v1.20.0");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={null}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenStatus={onOpenStatus}
          onOpenUpdate={onOpenUpdate}
          syncRunning={false}
          updateBadge={{ kind: "needs_support" }}
        />
      );
    });
    expect(versionButton?.dataset.updateState).toBe("needs_support");
    expect(versionButton?.textContent).toContain("需协助");
    expect(versionButton?.getAttribute("aria-label")).toContain("需协助");

    await act(async () => root?.render(
      <Sidebar {...baseSidebarProps} health={null} error={null} dashboard={null} onSync={() => {}}
        onOpenUpdate={onOpenUpdate} syncRunning={false} />
    ));
    expect(banner?.dataset.updateState).toBeUndefined();
    expect(versionButton?.textContent).toBe(`v${packageJson.version}`);
    expect(versionButton?.getAttribute("aria-label")).toBe(`软件更新，当前版本 v${packageJson.version}`);
  });

  it("applies the desktop embed layout: header drag region and compact version badge", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Header
          health={null}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenJobs={() => {}}
          syncRunning={false}
          embedMode="desktop"
          onOpenUpdate={() => {}}
        />
      );
    });

    const header = container.querySelector("header");
    expect(header?.getAttribute("data-window-drag")).toBe("true");
    expect(header?.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(container.querySelector("#software-update-trigger")).toBeNull();

    document.documentElement.dataset.desktopPlatform = "windows";
    try {
      await act(async () => {
        root?.render(
          <Sidebar
            {...baseSidebarProps}
            health={null}
            error={null}
            syncRunning={false}
            embedMode="desktop"
            onOpenUpdate={() => {}}
          />
        );
      });
      const versionBadge = container.querySelector(".brand-banner-silver__version");
      expect(versionBadge?.textContent).toBe(`v${packageJson.version}`);
      expect(versionBadge?.getAttribute("aria-label")).toBe(`版本 v${packageJson.version}`);
    } finally {
      delete document.documentElement.dataset.desktopPlatform;
    }
  });

  it("renders compact sync menu and triggers inbound/outbound sync actions", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const onSync = vi.fn();

    await act(async () => {
      root?.render(
        <Header
          health={null}
          error={null}
          dashboard={null}
          onSync={onSync}
          onOpenJobs={() => {}}
          syncRunning={false}
          embedMode="desktop"
          onOpenUpdate={() => {}}
        />
      );
    });

    const compactTrigger = container.querySelector<HTMLButtonElement>(".zymail-header__sync-compact-caret");
    expect(compactTrigger).not.toBeNull();

    await act(async () => {
      compactTrigger?.click();
    });

    const items = Array.from(container.querySelectorAll<HTMLButtonElement>(".zymail-header__sync-menu-item"));
    expect(items).toHaveLength(3);

    await act(async () => {
      items[0]?.click();
    });
    expect(onSync).toHaveBeenCalledWith("fetch");
  });

  it("renders Windows Fluent caption buttons when desktop platform is windows", async () => {
    document.documentElement.dataset.desktopPlatform = "windows";
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    try {
      await act(async () => {
        root?.render(
          <Header
            health={null}
            error={null}
            dashboard={null}
            onSync={() => {}}
            onOpenJobs={() => {}}
            syncRunning={false}
            embedMode="desktop"
            onOpenUpdate={() => {}}
          />
        );
      });

      const controls = container.querySelector(".zymail-header__window-controls");
      expect(controls).not.toBeNull();
      expect(controls?.querySelectorAll(".zymail-win-caption-btn")).toHaveLength(3);
      expect(controls?.querySelector(".zymail-win-caption-btn--close")).not.toBeNull();
    } finally {
      delete document.documentElement.dataset.desktopPlatform;
    }
  });

  it("renders dual-tone brand wordmark, updated tagline, syncing state, and home navigation anchor", async () => {
    const onNavigateHome = vi.fn();
    const onOpenUpdate = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={null}
          error={null}
          onSync={() => {}}
          onNavigateHome={onNavigateHome}
          onOpenUpdate={onOpenUpdate}
          syncRunning={true}
        />
      );
    });

    const banner = container.querySelector<HTMLElement>(".brand-banner-silver");
    expect(banner?.dataset.syncing).toBe("true");
    expect(container.querySelector(".brand-banner-silver__title-primary")?.textContent).toBe("小原");
    expect(container.querySelector(".brand-banner-silver__title-accent")?.textContent).toBe("Mail");

    const iconBtn = container.querySelector<HTMLButtonElement>(".brand-banner-silver__icon-btn");
    const titleBtn = container.querySelector<HTMLButtonElement>(".brand-banner-silver__title-btn");
    expect(iconBtn).not.toBeNull();
    expect(titleBtn).not.toBeNull();
    expect(iconBtn?.querySelector("button")).toBeNull();
    expect(titleBtn?.querySelector("button")).toBeNull();

    await act(async () => {
      iconBtn?.click();
      titleBtn?.click();
    });
    expect(onNavigateHome).toHaveBeenCalledTimes(2);
    expect(onOpenUpdate).not.toHaveBeenCalled();
  });
});
