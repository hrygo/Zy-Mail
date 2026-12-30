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

  it("keeps brand/version out of sidebar topbar and shows web update trigger directly in footer", async () => {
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
          onOpenUpdate={() => {}}
        />
      );
    });

    const versionBadge = container.querySelector(".brand-banner-silver__version");
    expect(versionBadge?.textContent).toContain(`v${packageJson.version}`);
    expect(versionBadge?.getAttribute("aria-label")).toContain(`当前版本 v${packageJson.version}`);
    expect(container.querySelector(".sidebar-nav__topbar .brand-banner-silver")).toBeNull();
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

    const versionButton = container.querySelector<HTMLButtonElement>("button#software-update-trigger");
    expect(container.querySelector(".sidebar-nav__topbar .brand-banner-silver")).toBeNull();
    expect(versionButton).not.toBeNull();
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
    expect(versionButton?.dataset.updateState).toBeUndefined();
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
      expect(container.querySelector("#software-update-trigger")).toBeNull();
      expect(container.querySelector(".sidebar-hub__meta-footer")).toBeNull();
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

    const items = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".zymail-header__sync-menu-item"));
    expect(items).toHaveLength(3);
    const portalMenu = document.body.querySelector(".zymail-header__sync-menu");
    expect(portalMenu?.parentElement).toBe(document.body);
    expect(container.querySelector(".zymail-header__sync-menu")).toBeNull();
    expect(container.querySelector(".zymail-header__btn--onboarding")).toBeNull();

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

  it("removes top-left brand/version from sidebar topbar and places brand meta inside footer drawer", async () => {
    const onOpenStatus = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseSidebarProps}
          health={{ sessionState: "needs_action" }}
          error={null}
          onSync={() => {}}
          onOpenStatus={onOpenStatus}
          syncRunning={true}
        />
      );
    });

    expect(container.querySelector(".sidebar-nav__topbar .brand-banner-silver")).toBeNull();
    expect(container.querySelector(".sidebar-nav__topbar [data-testid='sidebar-compose']")).not.toBeNull();
    expect(container.querySelector(".sidebar-hub__meta-footer")).toBeNull();

    await act(async () => {
      root?.render(
        <Header
          health={{ sessionState: "needs_action" }}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenStatus={onOpenStatus}
          syncRunning={false}
        />
      );
    });
    const sessionAlert = container.querySelector<HTMLButtonElement>(".zymail-header__session-alert");
    expect(sessionAlert?.textContent).toContain("Coremail 待重登");
    await act(async () => {
      sessionAlert?.click();
    });
    expect(onOpenStatus).toHaveBeenCalledTimes(1);
  });

  it("renders a dedicated drag spacer in desktop mode and retains fetchSent inside the compact sync menu", async () => {
    const onSync = vi.fn();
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
            onSync={onSync}
            onOpenJobs={() => {}}
            syncRunning={false}
            embedMode="desktop"
          />
        );
      });

      const spacer = container.querySelector(".zymail-header__drag-spacer");
      expect(spacer).not.toBeNull();
      expect(spacer?.getAttribute("data-window-drag")).toBe("true");
      expect(spacer?.hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(spacer?.getAttribute("aria-hidden")).toBe("true");
      expect(container.querySelector(".zymail-header__drag-spacer--trailing")).not.toBeNull();

      const caret = container.querySelector<HTMLButtonElement>(".zymail-header__sync-compact-caret");
      await act(async () => {
        caret?.click();
      });

      const sentBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".zymail-header__sync-menu-item"))
        .find((btn) => btn.textContent?.includes("同步发件箱"));
      expect(sentBtn).not.toBeUndefined();

      await act(async () => {
        sentBtn?.click();
      });
      expect(onSync).toHaveBeenCalledWith("fetchSent");
    } finally {
      delete document.documentElement.dataset.desktopPlatform;
    }
  });

  it("centers the search slot with a clickable ⌘K button and renders healthy sync dot", async () => {
    const onOpenCommandPalette = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Header
          health={{ sessionState: "healthy" }}
          error={null}
          dashboard={null}
          onSync={() => {}}
          onOpenCommandPalette={onOpenCommandPalette}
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

    const header = container.querySelector("header")!;
    expect(header.querySelector(".zymail-header__right .zymail-header__search-slot")).toBeNull();
    expect(header.querySelector(".zymail-header__search-slot")).not.toBeNull();
    expect(header.querySelector('[data-testid="header-sync-healthy-dot"]')).not.toBeNull();

    const cmdkBtn = header.querySelector<HTMLButtonElement>(".global-mail-search__cmdk-btn");
    expect(cmdkBtn?.textContent).toBe("⌘K");
    await act(async () => { cmdkBtn?.click(); });
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
  });

  it("supports ArrowDown/ArrowUp cycling and Escape focus restoration on the sync menu", async () => {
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
          onOpenStatus={() => {}}
          syncRunning={false}
        />,
      );
    });

    const caret = container.querySelector<HTMLButtonElement>(".zymail-header__sync-compact-caret")!;
    caret.focus();
    await act(async () => {
      caret.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    });

    const items = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(document.activeElement).toBe(items[0]);

    await act(async () => {
      items[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(items[1]);

    await act(async () => {
      items[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(items[0]);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector(".zymail-header__sync-menu")).toBeNull();
    expect(document.activeElement).toBe(caret);
  });
});
