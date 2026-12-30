import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnboardingModal } from "../OnboardingModal";
import type { RuntimeSurfaceInfo } from "../../utils/hostSurface";

describe("OnboardingModal host surface isolation & de-preferenced guide", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (window as unknown as Record<string, unknown>).__TAURI__;
  });

  async function renderLastStep(
    surfaceOverride: RuntimeSurfaceInfo,
    onOpenSettings = vi.fn(),
    onClose = vi.fn(),
  ) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <OnboardingModal
          isOpen
          onClose={onClose}
          onOpenSettings={onOpenSettings}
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
    return { container, onOpenSettings, onClose, unmount: () => act(() => root.unmount()) };
  }

  it("removes duplicated desktop preference controls and links directly to unified Settings in standalone-desktop", async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_preferences") {
        return { tray_enabled: true, autostart_enabled: true, notifications_enabled: false, onboarding_completed: false };
      }
      if (cmd === "set_onboarding_completed") {
        return { tray_enabled: true, autostart_enabled: true, notifications_enabled: false, onboarding_completed: true };
      }
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const { container, onOpenSettings, onClose, unmount } = await renderLastStep({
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

    expect(container.querySelector('[data-testid="standalone-desktop-preferences"]')).toBeNull();
    expect(container.querySelector('[data-testid="standalone-export-diagnostics"]')).toBeNull();
    expect(container.querySelector('[data-testid="standalone-badge-mode"]')).toBeNull();
    expect(container.querySelector('[data-testid="standalone-notification-permission-status"]')).toBeNull();
    expect(container.textContent).toContain("偏好设置（⌘,）");

    const openSettingsBtn = container.querySelector<HTMLButtonElement>('[data-testid="onboarding-open-settings"]')!;
    expect(openSettingsBtn).not.toBeNull();
    await act(async () => {
      openSettingsBtn.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("set_onboarding_completed", { enabled: true });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it("hides desktop toggles and invokes zero Tauri commands in browser-cli", async () => {
    const invokeMock = vi.fn();
    const isPermissionGranted = vi.fn(async () => true);
    const requestPermission = vi.fn(async () => "granted");
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: invokeMock },
      notification: { isPermissionGranted, requestPermission },
    };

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
    expect(container.querySelector('[data-testid="standalone-badge-mode"]')).toBeNull();
    expect(container.querySelector('[data-testid="standalone-notification-permission-status"]')).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(isPermissionGranted).not.toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();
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
