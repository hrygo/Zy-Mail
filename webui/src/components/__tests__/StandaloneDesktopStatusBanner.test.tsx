import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StandaloneDesktopStatusBanner } from "../StandaloneDesktopStatusBanner";
import type { DesktopRuntimeSnapshot, RuntimeSurfaceInfo } from "../../utils/hostSurface";

describe("StandaloneDesktopStatusBanner", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (window as unknown as Record<string, unknown>).__TAURI__;
  });

  const standaloneSurface: RuntimeSurfaceInfo = {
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

  it("renders legacy 1.29.0 migration prompt and dispatches confirm_legacy_cli_takeover on standalone-desktop", async () => {
    const initialSnap: DesktopRuntimeSnapshot = {
      phase: "needs_legacy_migration",
      dataDir: "/Users/test/.coremail-local",
      holder: null,
      webuiPort: null,
      webuiOrigin: null,
      canonicalAccountEmail: null,
      keychainDegraded: true,
      keychainRotated: false,
      legacyService: {
        kind: "macos_launch_agent",
        descriptor: "/Users/test/Library/LaunchAgents/com.zymail.webui.plist",
        active: true,
      },
      lastError: null,
    };
    const nextSnap: DesktopRuntimeSnapshot = {
      ...initialSnap,
      phase: "needs_login",
      legacyService: null,
    };

    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_runtime_status") return initialSnap;
      if (cmd === "confirm_legacy_cli_takeover") {
        return { outcome: { taken_over_in_place: { schema_version: 1 } }, runtime: nextSnap };
      }
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });

    expect(container.querySelector('[data-testid="legacy-cli-migration-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="keychain-degraded-banner"]')).not.toBeNull();

    const confirmBtn = container.querySelector('[data-testid="legacy-migration-confirm"]') as HTMLButtonElement;
    await act(async () => {
      confirmBtn.click();
    });

    expect(invokeMock).toHaveBeenCalledWith("confirm_legacy_cli_takeover", { confirm: true });
    expect(container.querySelector('[data-testid="legacy-cli-migration-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="keychain-degraded-banner"]')).not.toBeNull();

    await act(async () => root.unmount());
  });

  it("renders nothing and invokes zero Tauri commands in embed-dsh", async () => {
    const invokeMock = vi.fn();
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <StandaloneDesktopStatusBanner
          surfaceOverride={{
            surface: "embed-dsh",
            holder: "dsh-work",
            desktopCapabilities: {
              tray: false,
              autostart: false,
              nativeNotifications: false,
              diagnosticExport: false,
            },
          }}
        />,
      );
    });

    expect(container.querySelector('[data-testid="standalone-desktop-status-banner"]')).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });

  it("renders native login trigger in needs_login phase and invokes open + harvest IPC commands", async () => {
    const needsLoginSnap: DesktopRuntimeSnapshot = {
      phase: "needs_login",
      dataDir: "/Users/test/.coremail-local",
      holder: "coremail-standalone",
      webuiPort: 18423,
      webuiOrigin: null,
      canonicalAccountEmail: null,
      keychainDegraded: false,
      keychainRotated: false,
      legacyService: null,
      lastError: null,
    };
    const readySnap: DesktopRuntimeSnapshot = {
      ...needsLoginSnap,
      phase: "ready",
      canonicalAccountEmail: "alice@example.com",
    };

    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_runtime_status") return needsLoginSnap;
      if (cmd === "open_coremail_login_webview") return null;
      if (cmd === "harvest_native_login_from_auth_window") return readySnap;
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });

    expect(container.querySelector('[data-testid="standalone-native-login-banner"]')).not.toBeNull();
    const urlInput = container.querySelector('[data-testid="native-login-url-input"]') as HTMLInputElement;
    const emailInput = container.querySelector('[data-testid="native-login-email-input"]') as HTMLInputElement;
    const openBtn = container.querySelector('[data-testid="native-login-open-btn"]') as HTMLButtonElement;
    const harvestBtn = container.querySelector('[data-testid="native-login-harvest-btn"]') as HTMLButtonElement;

    const targetUrl = ["https", "mail.corp.local/coremail/index.jsp"].join("://");
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      nativeSetter?.call(urlInput, targetUrl);
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
      nativeSetter?.call(emailInput, "alice@example.com");
      emailInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      openBtn.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("open_coremail_login_webview", {
      coremailUrl: targetUrl,
      accountEmail: "alice@example.com",
    });

    await act(async () => {
      harvestBtn.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("harvest_native_login_from_auth_window", {
      payload: {
        canonicalAccountEmail: "alice@example.com",
        expectedCoremailUrl: targetUrl,
        auth: null,
      },
    });
    expect(container.querySelector('[data-testid="standalone-native-login-banner"]')).toBeNull();

    await act(async () => root.unmount());
  });

  it("renders error recovery banner with sanitized diagnostics export when phase is error", async () => {
    const errorSnap: DesktopRuntimeSnapshot = {
      phase: "error",
      dataDir: "/Users/test/.coremail-local",
      holder: "coremail-standalone",
      webuiPort: 43123,
      webuiOrigin: ["http", "127.0.0.1:43123"].join("://"),
      canonicalAccountEmail: "alice@example.com",
      keychainDegraded: false,
      keychainRotated: false,
      legacyService: null,
      lastError: "Sidecar crashed 3 times within 5 minutes",
    };

    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_runtime_status") return errorSnap;
      if (cmd === "export_sanitized_diagnostics") {
        return "/Users/test/.coremail-local/logs/desktop-diagnostics-sanitized.log";
      }
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });

    const errBanner = container.querySelector('[data-testid="standalone-desktop-error-banner"]');
    expect(errBanner).not.toBeNull();
    expect(errBanner?.textContent).toContain("Sidecar crashed 3 times within 5 minutes");

    const exportBtn = container.querySelector(
      '[data-testid="standalone-export-diagnostics-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      exportBtn.click();
    });

    expect(invokeMock).toHaveBeenCalledWith("export_sanitized_diagnostics", undefined);
    const feedback = container.querySelector('[data-testid="standalone-error-feedback"]');
    expect(feedback?.textContent).toContain("desktop-diagnostics-sanitized.log");

    await act(async () => root.unmount());
  });
});
