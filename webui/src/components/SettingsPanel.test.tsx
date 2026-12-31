import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "./SettingsPanel";
import type { RuntimeSurfaceInfo } from "../utils/hostSurface";

const DESKTOP_SURFACE: RuntimeSurfaceInfo = {
  surface: "standalone-desktop",
  holder: "coremail-standalone",
  desktopCapabilities: {
    tray: true,
    autostart: true,
    nativeNotifications: true,
    diagnosticExport: true,
  },
  playwrightDisabled: true,
};

const BROWSER_SURFACE: RuntimeSurfaceInfo = {
  surface: "browser-cli",
  holder: null,
  desktopCapabilities: {
    tray: false,
    autostart: false,
    nativeNotifications: false,
    diagnosticExport: false,
  },
};

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  delete (window as unknown as Record<string, unknown>).__TAURI__;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderSettings(props: Partial<React.ComponentProps<typeof SettingsPanel>> = {}) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], components: [], data_flows: [] }), { status: 200 })));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <SettingsPanel
        onBack={vi.fn()}
        surfaceOverride={BROWSER_SURFACE}
        {...props}
      />,
    );
  });
  return container;
}

describe("SettingsPanel", () => {
  it("renders all 6 settings tabs, handles back navigation, and keeps browser-cli free of Tauri IPC calls", async () => {
    const invokeMock = vi.fn();
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };
    const onBack = vi.fn();

    const el = await renderSettings({
      returnLabel: "返回收件箱",
      onBack,
      surfaceOverride: BROWSER_SURFACE,
    });

    const tabs = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(6);
    expect(tabs.map((t) => t.textContent)).toEqual([
      expect.stringContaining("通用与桌面"),
      expect.stringContaining("通知与免打扰"),
      expect.stringContaining("账户与同步"),
      expect.stringContaining("规则与保护"),
      expect.stringContaining("AI 与宿主集成"),
      expect.stringContaining("快捷键与更新"),
    ]);
    expect(el.querySelector('[data-testid="settings-browser-notice"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="settings-overview-jump-notifications"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="standalone-badge-mode"]')).toBeNull();
    expect(el.textContent).not.toContain("macOS 菜单栏自适应单色模板图标");
    expect(el.textContent).not.toContain("唯一脱敏诊断导出入口");
    expect(el.querySelectorAll("h1")).toHaveLength(1);

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-overview-jump-notifications"]')?.click();
    });
    expect(el.querySelector('[data-testid="settings-notifications-browser-notice"]')).not.toBeNull();

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-tab-account"]')?.click();
      await Promise.resolve();
    });
    expect(el.querySelectorAll("h1")).toHaveLength(1);
    expect(el.querySelector(".settings-content-pane .zy-page-header-fallback")).toBeNull();

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-tab-integration"]')?.click();
    });
    expect(el.querySelector('[data-testid="settings-integration-browser-notice"]')).not.toBeNull();

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-tab-shortcuts"]')?.click();
    });
    expect(el.textContent).toContain("应用与视图切换");
    expect(el.textContent).toContain("⌘N");
    expect(el.textContent).toContain("⌘,");
    expect(el.textContent).toContain("⌘\\");
    expect(el.textContent).not.toContain("vv2.");
    expect(el.textContent).not.toContain("桌面端仅提供只读更新发现");

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-back-btn"]')?.click();
    });
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("supports DND 1h and today-rest, integration retry, and diagnostics export on standalone-desktop", async () => {
    const prefs = {
      tray_enabled: true,
      autostart_enabled: false,
      notifications_enabled: true,
      onboarding_completed: true,
      badge_mode: "priority_and_approvals",
      notification_privacy_mode: "summary",
      dnd_until_epoch_ms: null as number | null,
    };
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_desktop_preferences") return { ...prefs };
      if (cmd === "set_dnd_until") {
        prefs.dnd_until_epoch_ms = args?.epochMs as number | null;
        return { ...prefs };
      }
      if (cmd === "get_desktop_integration_status") {
        return {
          schemaVersion: 1,
          appVersion: "2.3.0",
          status: "attention",
          checkedAtEpochSeconds: 1,
          cli: { status: "ready", state: "installed", wrapperPath: "/usr/local/bin/zy-mail", inPath: true, pathIntegration: "ok" },
          skills: { status: "synced", hosts: ["codex"], unchanged: [], skippedHosts: [] },
          dshPlugin: { status: "attention", profiles: ["desktop"], hostActivation: "restart_required" },
          hostActivation: "restart_required",
        };
      }
      if (cmd === "retry_desktop_integration") {
        return {
          schemaVersion: 1,
          appVersion: "2.3.0",
          status: "ready",
          checkedAtEpochSeconds: 2,
          cli: { status: "ready", state: "installed", wrapperPath: "/usr/local/bin/zy-mail", inPath: true, pathIntegration: "ok" },
          skills: { status: "synced", hosts: ["codex"], unchanged: [], skippedHosts: [] },
          dshPlugin: { status: "ready", profiles: ["desktop"], hostActivation: "ready" },
          hostActivation: "ready",
        };
      }
      if (cmd === "export_sanitized_diagnostics") {
        return "/tmp/diagnostics-sanitized.log";
      }
      return { ...prefs };
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: invokeMock },
      notification: { isPermissionGranted: vi.fn(async () => true), requestPermission: vi.fn(async () => "granted") },
    };

    const el = await renderSettings({
      initialSection: "notifications",
      surfaceOverride: DESKTOP_SURFACE,
    });
    await act(async () => {
      await Promise.resolve();
    });

    const todayRestBtn = el.querySelector<HTMLButtonElement>('[data-testid="standalone-dnd-today-rest"]');
    expect(todayRestBtn).not.toBeNull();
    await act(async () => {
      todayRestBtn?.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("set_dnd_until", { epochMs: expect.any(Number) });
    expect(el.querySelector('[data-testid="standalone-dnd-toggle"]')?.textContent).toContain("取消免打扰");

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="standalone-dnd-toggle"]')?.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("set_dnd_until", { epochMs: null });

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-tab-integration"]')?.click();
      await Promise.resolve();
    });
    expect(el.textContent).toContain("需关注");
    expect(el.textContent).toContain("codex");

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-integration-retry"]')?.click();
      await Promise.resolve();
    });
    expect(invokeMock).toHaveBeenCalledWith("retry_desktop_integration", undefined);
    expect(el.textContent).toContain("已就绪");

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-export-diagnostics"]')?.click();
      await Promise.resolve();
    });
    expect(el.querySelector('[data-testid="settings-diagnostics-status"]')?.textContent)
      .toContain("/tmp/diagnostics-sanitized.log");
  });

  it("embeds rules panels without duplicate headers, resets scroll, and enforces dirty guards on switch", async () => {
    const onNavigationGuardChange = vi.fn();
    const onNavigateWorkspace = vi.fn();
    const onSectionChange = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/priority-rules") {
        return new Response(
          JSON.stringify({ schema_version: 1, revision: 1, updated_at: "2026-08-31T09:00:00+08:00", rules: [] }),
          { status: 200 },
        );
      }
      if (url === "/api/protected-recipients") {
        return new Response(
          JSON.stringify({ available: true, policy_version: "1.0.0", entries: [], history: [] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ items: [], components: [], data_flows: [] }), { status: 200 });
    }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <SettingsPanel
          initialSection="rules"
          onBack={vi.fn()}
          onNavigationGuardChange={onNavigationGuardChange}
          onNavigateWorkspace={onNavigateWorkspace}
          onSectionChange={onSectionChange}
          surfaceOverride={BROWSER_SURFACE}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const el = container;
    expect(el.querySelectorAll("h1")).toHaveLength(1);
    expect(el.querySelector(".settings-content-pane .zy-page-header-fallback")).toBeNull();
    expect(el.querySelector('[data-testid="priority-rules-inline-toolbar"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="settings-knowledge-policy-boundary"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="settings-rules-tab-priority"]')?.getAttribute("aria-selected")).toBe("true");
    expect(onNavigationGuardChange.mock.calls.some(([arg]) => typeof arg === "function")).toBe(true);

    const contentPane = el.querySelector<HTMLDivElement>(".settings-content-pane")!;
    contentPane.scrollTop = 240;

    // Trigger dirty draft state via "新增发件人规则" and verify switch is blocked until confirmed.
    const addSenderBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("新增发件人规则"),
    );
    expect(addSenderBtn).toBeDefined();
    await act(async () => {
      addSenderBtn?.click();
      await Promise.resolve();
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-rules-tab-protected"]')?.click();
      await Promise.resolve();
    });
    // Cancel leave -> stays on priority tab
    const stayBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("继续编辑"),
    );
    expect(stayBtn).toBeDefined();
    await act(async () => {
      stayBtn?.click();
      await Promise.resolve();
    });
    expect(el.querySelector('[data-testid="settings-rules-tab-priority"]')?.getAttribute("aria-selected")).toBe("true");
    expect(onSectionChange).not.toHaveBeenCalled();

    // Retry switch and confirm leave -> moves to protected, calls onSectionChange, resets scrollTop
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-rules-tab-protected"]')?.click();
      await Promise.resolve();
    });
    const leaveBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("放弃") || b.textContent?.includes("离开"),
    );
    expect(leaveBtn).toBeDefined();
    await act(async () => {
      leaveBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(el.querySelector('[data-testid="settings-rules-tab-protected"]')?.getAttribute("aria-selected")).toBe("true");
    expect(onSectionChange).toHaveBeenCalledWith("rules", "protected");
    expect(el.querySelector('[data-testid="protected-recipients-inline-toolbar"]')).not.toBeNull();
    expect(el.querySelectorAll("h1")).toHaveLength(1);
    expect(contentPane.scrollTop).toBe(0);

    // Clicking boundary CTA navigates to knowledge workspace
    const workspaceBtn = el.querySelector<HTMLButtonElement>('[data-testid="settings-knowledge-policy-boundary"] button');
    expect(workspaceBtn).not.toBeNull();
    await act(async () => {
      workspaceBtn?.click();
    });
    expect(onNavigateWorkspace).toHaveBeenCalledTimes(1);
  });

  it("supports 3-state appearance switching in both browser and desktop modes", async () => {
    const el = await renderSettings({
      initialSection: "general",
      surfaceOverride: BROWSER_SURFACE,
    });
    const darkRadio = el.querySelector<HTMLButtonElement>('[data-testid="settings-appearance-dark"]')!;
    const systemRadio = el.querySelector<HTMLButtonElement>('[data-testid="settings-appearance-system"]')!;
    expect(darkRadio).not.toBeNull();
    await act(async () => {
      darkRadio.click();
    });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(darkRadio.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      systemRadio.click();
    });
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(systemRadio.getAttribute("aria-checked")).toBe("true");

    const onAppearanceModeChange = vi.fn();
    await act(async () => {
      root?.render(
        <SettingsPanel
          initialSection="general"
          onBack={vi.fn()}
          appearanceMode="light"
          onAppearanceModeChange={onAppearanceModeChange}
          surfaceOverride={DESKTOP_SURFACE}
        />,
      );
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-appearance-dark"]')?.click();
    });
    expect(onAppearanceModeChange).toHaveBeenCalledWith("dark");
  });

  it("toggles silent auto-update preference and shows restart button when update is staged", async () => {
    const prefs = {
      tray_enabled: true,
      autostart_enabled: false,
      notifications_enabled: true,
      auto_update_enabled: true,
      onboarding_completed: true,
    };
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_desktop_preferences") return { ...prefs };
      if (cmd === "set_auto_update_enabled") {
        prefs.auto_update_enabled = Boolean(args?.enabled);
        return { ...prefs };
      }
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };
    const onRestartToUpdate = vi.fn();
    const onCheckDesktopUpdate = vi.fn();

    const el = await renderSettings({
      initialSection: "general",
      surfaceOverride: DESKTOP_SURFACE,
      desktopUpdateState: {
        schemaVersion: 1,
        phase: "ready_to_restart",
        autoUpdateEnabled: true,
        currentVersion: "2.4.2",
        targetVersion: "2.4.3",
        downloadReceivedBytes: 0,
        readyToRestart: true,
      },
      onRestartToUpdate,
      onCheckDesktopUpdate,
    });
    await act(async () => {
      await Promise.resolve();
    });
    const toggle = el.querySelector<HTMLInputElement>('[data-testid="standalone-auto-update-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.checked).toBe(true);
    await act(async () => {
      toggle?.click();
      await Promise.resolve();
    });
    expect(invokeMock).toHaveBeenCalledWith("set_auto_update_enabled", { enabled: false });

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-tab-shortcuts"]')?.click();
    });
    expect(el.querySelector('[data-testid="settings-update-summary"]')?.textContent).toContain("v2.4.3 已下载校验就绪");
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="settings-restart-update"]')?.click();
    });
    expect(onRestartToUpdate).toHaveBeenCalledTimes(1);
  });
});
