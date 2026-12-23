import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnboardingModal } from "../OnboardingModal";
import type { RuntimeSurfaceInfo } from "../../utils/hostSurface";

describe("OnboardingModal host surface isolation", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (window as unknown as Record<string, unknown>).__TAURI__;
  });

  async function renderLastStep(surfaceOverride: RuntimeSurfaceInfo) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <OnboardingModal
          isOpen
          onClose={() => {}}
          surfaceOverride={surfaceOverride}
        />,
      );
    });
    const navButtons = Array.from(container.querySelectorAll("button"));
    const lastTab = navButtons.find((btn) => btn.textContent?.includes("安心保障"));
    if (lastTab) {
      await act(async () => {
        lastTab.click();
      });
    }
    return { container, unmount: () => act(() => root.unmount()) };
  }

  it("hydrates desktop preferences, toggles autostart, and exports sanitized diagnostics only in standalone-desktop", async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_preferences") {
        return { tray_enabled: true, autostart_enabled: true, notifications_enabled: false };
      }
      if (cmd === "export_sanitized_diagnostics") {
        return "/tmp/desktop-diagnostics-sanitized.log";
      }
      return { tray_enabled: true, autostart_enabled: false, notifications_enabled: false };
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const { container, unmount } = await renderLastStep({
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: {
        tray: true,
        autostart: true,
        nativeNotifications: true,
        diagnosticExport: true,
      },
      playwrightDisabled: true,
    });

    const prefs = container.querySelector('[data-testid="standalone-desktop-preferences"]');
    expect(prefs).not.toBeNull();
    expect(prefs?.textContent).toContain("关闭窗口时最小化到系统托盘");
    expect(prefs?.textContent).toContain("开机自动启动 小原 Mail");
    expect(prefs?.textContent).toContain("启用系统新邮件通知");
    expect(invokeMock).toHaveBeenCalledWith("get_desktop_preferences", undefined);

    const autostartLabel = Array.from(container.querySelectorAll<HTMLLabelElement>("label.onboarding-pref-row"))
      .find((label) => label.textContent?.includes("开机自动启动 小原 Mail"));
    const autostartToggle = autostartLabel?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(autostartToggle?.checked).toBe(true);
    expect(autostartToggle?.closest("label")).toBe(autostartLabel);
    await act(async () => {
      autostartLabel?.click();
    });
    expect(autostartToggle?.checked).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith("set_autostart_enabled", { enabled: false });

    const exportBtn = container.querySelector('[data-testid="standalone-export-diagnostics"]') as HTMLButtonElement | null;
    expect(exportBtn).not.toBeNull();
    await act(async () => {
      exportBtn?.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("export_sanitized_diagnostics", undefined);
    expect(container.querySelector('[data-testid="standalone-export-diagnostics-status"]')?.textContent)
      .toContain("/tmp/desktop-diagnostics-sanitized.log");

    await unmount();
  });

  it("completely hides standalone desktop toggles and invokes zero Tauri commands in browser-cli", async () => {
    const invokeMock = vi.fn();
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const { container, unmount } = await renderLastStep({
      surface: "browser-cli",
      holder: null,
      desktopCapabilities: {
        tray: false,
        autostart: false,
        nativeNotifications: false,
        diagnosticExport: false,
      },
      playwrightDisabled: true,
    });

    expect(container.querySelector('[data-testid="standalone-desktop-preferences"]')).toBeNull();
    expect(container.querySelector('[data-testid="standalone-export-diagnostics"]')).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
    await unmount();
  });


  it("stays dismissed across launches when desktop preferences record a completed onboarding", async () => {
    const onClose = vi.fn();
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_preferences") {
        return { tray_enabled: true, autostart_enabled: false, notifications_enabled: true, onboarding_completed: true };
      }
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <OnboardingModal isOpen onClose={onClose} surfaceOverride={{
          surface: "standalone-desktop",
          holder: "coremail-standalone",
          desktopCapabilities: { tray: true, autostart: true, nativeNotifications: true, diagnosticExport: true },
          playwrightDisabled: true,
        }} />,
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".onboarding-overlay")).toBeNull();
    await act(() => root.unmount());
  });

  it("persists onboarding completion to the durable desktop preference in standalone-desktop", async () => {
    const onClose = vi.fn();
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_preferences") {
        return { tray_enabled: true, autostart_enabled: false, notifications_enabled: true, onboarding_completed: false };
      }
      if (cmd === "set_onboarding_completed") {
        return { tray_enabled: true, autostart_enabled: false, notifications_enabled: true, onboarding_completed: true };
      }
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <OnboardingModal isOpen onClose={onClose} surfaceOverride={{
          surface: "standalone-desktop",
          holder: "coremail-standalone",
          desktopCapabilities: { tray: true, autostart: true, nativeNotifications: true, diagnosticExport: true },
          playwrightDisabled: true,
        }} />,
      );
    });
    const skipButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("跳过指南"));
    expect(skipButton).not.toBeUndefined();
    await act(async () => {
      skipButton?.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("set_onboarding_completed", { enabled: true });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(() => root.unmount());
  });
});
