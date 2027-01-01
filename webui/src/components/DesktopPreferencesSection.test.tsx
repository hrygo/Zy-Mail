import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopPreferencesSection } from "./DesktopPreferencesSection";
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
  playwrightDisabled: true,
};

describe("DesktopPreferencesSection", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (window as unknown as Record<string, unknown>).__TAURI__;
    vi.restoreAllMocks();
  });

  async function renderSection(
    mode: "general" | "notifications",
    surfaceInfo: RuntimeSurfaceInfo,
  ) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DesktopPreferencesSection mode={mode} surfaceInfo={surfaceInfo} active />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    return { container, unmount: () => act(() => root.unmount()) };
  }

  it("hydrates and toggles tray and autostart in general mode without rendering notification controls", async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_preferences") {
        return { tray_enabled: true, autostart_enabled: true, notifications_enabled: false };
      }
      return { tray_enabled: true, autostart_enabled: false, notifications_enabled: false };
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const { container, unmount } = await renderSection("general", DESKTOP_SURFACE);
    const root = container.querySelector('[data-testid="settings-desktop-general"]');
    expect(root).not.toBeNull();
    expect(root?.textContent).toContain("关闭窗口时最小化到系统托盘");
    expect(root?.textContent).toContain("开机自动启动 小原 Mail");
    expect(container.querySelector('[data-testid="standalone-badge-mode"]')).toBeNull();
    expect(container.querySelector('[data-testid="standalone-export-diagnostics"]')).toBeNull();

    const autostartLabel = Array.from(container.querySelectorAll<HTMLLabelElement>("label.settings-pref-row"))
      .find((label) => label.textContent?.includes("开机自动启动 小原 Mail"));
    const autostartToggle = autostartLabel?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(autostartToggle?.getAttribute("role")).toBe("switch");
    expect(autostartToggle?.checked).toBe(true);
    await act(async () => {
      autostartLabel?.click();
    });
    expect(autostartToggle?.checked).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith("set_autostart_enabled", { enabled: false });
    await unmount();
  });

  it("renders null and invokes zero Tauri commands in browser-cli", async () => {
    const invokeMock = vi.fn();
    const isPermissionGranted = vi.fn(async () => true);
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: invokeMock },
      notification: { isPermissionGranted, requestPermission: vi.fn() },
    };

    const { container, unmount } = await renderSection("notifications", BROWSER_SURFACE);
    expect(container.firstChild).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(isPermissionGranted).not.toHaveBeenCalled();
    await unmount();
  });

  it("edits badge, privacy, DND (1h & today-rest), and reads native notification permission", async () => {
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
      if (cmd === "set_badge_mode") {
        prefs.badge_mode = args?.mode as string;
        return { ...prefs };
      }
      if (cmd === "set_notification_privacy_mode") {
        prefs.notification_privacy_mode = args?.mode as string;
        return { ...prefs };
      }
      if (cmd === "set_dnd_until") {
        prefs.dnd_until_epoch_ms = args?.epochMs as number | null;
        return { ...prefs };
      }
      return { ...prefs };
    });
    const isPermissionGranted = vi.fn(async () => true);
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: invokeMock },
      notification: { isPermissionGranted, requestPermission: vi.fn(async () => "granted") },
    };

    const { container, unmount } = await renderSection("notifications", DESKTOP_SURFACE);
    expect(container.querySelector('[data-testid="settings-desktop-notifications"]')).not.toBeNull();

    const badgeSelect = container.querySelector<HTMLSelectElement>('[data-testid="standalone-badge-mode"]')!;
    expect(badgeSelect.value).toBe("priority_and_approvals");
    await act(async () => {
      badgeSelect.value = "all_unread";
      badgeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(invokeMock).toHaveBeenCalledWith("set_badge_mode", { mode: "all_unread" });

    const privacySelect = container.querySelector<HTMLSelectElement>('[data-testid="standalone-notification-privacy"]')!;
    await act(async () => {
      privacySelect.value = "minimal";
      privacySelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(invokeMock).toHaveBeenCalledWith("set_notification_privacy_mode", { mode: "minimal" });

    const dndButton = container.querySelector<HTMLButtonElement>('[data-testid="standalone-dnd-toggle"]')!;
    await act(async () => {
      dndButton.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("set_dnd_until", { epochMs: expect.any(Number) });
    expect(dndButton.textContent).toContain("取消免打扰");

    await act(async () => {
      dndButton.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("set_dnd_until", { epochMs: null });
    expect(container.querySelector('[data-testid="standalone-dnd-today-rest"]')).not.toBeNull();
    expect(isPermissionGranted).toHaveBeenCalled();
    expect(container.querySelector('[data-testid="standalone-notification-permission-status"]')?.textContent)
      .toContain("已授权");
    await unmount();
  });

  it("shows guidance and degrades to in-app hints when system notification permission is denied", async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_preferences") {
        return {
          tray_enabled: true,
          autostart_enabled: false,
          notifications_enabled: true,
          onboarding_completed: true,
          badge_mode: "priority_and_approvals",
          notification_privacy_mode: "summary",
          dnd_until_epoch_ms: null,
        };
      }
      return null;
    });
    const isPermissionGranted = vi.fn(async () => false);
    const requestPermission = vi.fn(async () => "denied");
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: invokeMock },
      notification: { isPermissionGranted, requestPermission },
    };

    const { container, unmount } = await renderSection("notifications", DESKTOP_SURFACE);
    const status = container.querySelector('[data-testid="standalone-notification-permission-status"]');
    expect(status?.textContent).toContain("尚未授权");

    const requestButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="standalone-request-notification-permission"]',
    )!;
    await act(async () => {
      requestButton.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(requestPermission).toHaveBeenCalled();
    expect(status?.textContent).toContain("系统已拒绝通知权限");
    expect(status?.textContent).toContain("应用内提示");
    await unmount();
  });

  it("defaults auto_update_enabled to true, hydrates false, syncs authoritative result, and rolls back on null or error", async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_preferences") {
        return { tray_enabled: true, autostart_enabled: false, notifications_enabled: true };
      }
      if (cmd === "set_auto_update_enabled") {
        return { tray_enabled: true, autostart_enabled: false, notifications_enabled: true, auto_update_enabled: true };
      }
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const first = await renderSection("general", DESKTOP_SURFACE);
    const toggle1 = first.container.querySelector<HTMLInputElement>('[data-testid="standalone-auto-update-toggle"]')!;
    expect(toggle1.checked).toBe(true);
    await act(async () => {
      toggle1.click();
      await Promise.resolve();
    });
    // Authoritative backend response overrides optimistic false back to true.
    expect(toggle1.checked).toBe(true);
    await first.unmount();

    const invokeNull = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_preferences") {
        return { tray_enabled: true, autostart_enabled: false, notifications_enabled: true, auto_update_enabled: false };
      }
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeNull } };
    const second = await renderSection("general", DESKTOP_SURFACE);
    const toggle2 = second.container.querySelector<HTMLInputElement>('[data-testid="standalone-auto-update-toggle"]')!;
    expect(toggle2.checked).toBe(false);
    await act(async () => {
      toggle2.click();
      await Promise.resolve();
    });
    expect(toggle2.checked).toBe(false);
    await second.unmount();

    const invokeReject = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_preferences") {
        return { tray_enabled: true, autostart_enabled: false, notifications_enabled: true, auto_update_enabled: true };
      }
      throw new Error("boom");
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeReject } };
    const third = await renderSection("general", DESKTOP_SURFACE);
    const toggle3 = third.container.querySelector<HTMLInputElement>('[data-testid="standalone-auto-update-toggle"]')!;
    expect(toggle3.checked).toBe(true);
    await act(async () => {
      toggle3.click();
      await Promise.resolve();
    });
    expect(toggle3.checked).toBe(true);
    await third.unmount();
  });
});
