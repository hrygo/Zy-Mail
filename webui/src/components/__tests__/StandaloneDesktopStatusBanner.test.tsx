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
    expect(container.querySelector('[data-testid="keychain-degraded-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="desktop-banner-queue-badge"]')?.textContent).toBe("+1");

    const confirmBtn = container.querySelector('[data-testid="legacy-migration-confirm"]') as HTMLButtonElement;
    await act(async () => {
      confirmBtn.click();
    });

    expect(invokeMock).toHaveBeenCalledWith("confirm_legacy_cli_takeover", { confirm: true });
    expect(container.querySelector('[data-testid="legacy-cli-migration-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="standalone-native-login-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="keychain-degraded-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="desktop-banner-queue-badge"]')?.textContent).toBe("+1");

    await act(async () => root.unmount());
  });

  it("renders nothing and invokes zero Tauri commands in browser-cli", async () => {
    const invokeMock = vi.fn();
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <StandaloneDesktopStatusBanner
          surfaceOverride={{
            surface: "browser-cli",
            holder: null,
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
      if (cmd === "save_public_product_profile") {
        return {
          status: "created",
          profilePath: "/Users/test/.coremail-local/policies/product-profile.json",
          webmailUrl: "https://mail.corp.local/coremail/index.jsp",
          coremailApiBase: "https://mail.corp.local/coremail",
          profileId: "public-onboarding",
        };
      }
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


  it("validates the welcome inputs, writes the public product profile, then opens and harvests", async () => {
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
    const calls: Array<{ cmd: string; args: unknown }> = [];
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "get_desktop_runtime_status") return needsLoginSnap;
      if (cmd === "save_public_product_profile") {
        return {
          status: "created",
          profilePath: "/Users/test/.coremail-local/policies/product-profile.json",
          webmailUrl: args?.webmailUrl,
          coremailApiBase: "https://mail.corp.local/coremail",
          profileId: "public-onboarding",
        };
      }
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

    expect(container.querySelector('[data-testid="native-login-onboarding-hint"]')).not.toBeNull();
    const urlInput = container.querySelector('[data-testid="native-login-url-input"]') as HTMLInputElement;
    const emailInput = container.querySelector('[data-testid="native-login-email-input"]') as HTMLInputElement;
    const openBtn = container.querySelector('[data-testid="native-login-open-btn"]') as HTMLButtonElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    const targetUrl = ["https", "mail.corp.local/coremail/index.jsp"].join("://");

    // URL without an email: onboarding must not write or open anything.
    await act(async () => {
      nativeSetter?.call(urlInput, targetUrl);
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      openBtn.click();
    });
    expect(calls.some((call) => call.cmd === "save_public_product_profile")).toBe(false);
    expect(calls.some((call) => call.cmd === "open_coremail_login_webview")).toBe(false);
    expect(container.querySelector('[data-testid="native-login-feedback"]')?.textContent)
      .toContain("完整邮箱账号");

    await act(async () => {
      nativeSetter?.call(emailInput, "alice@example.com");
      emailInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      openBtn.click();
    });
    const afterOpen = calls.filter((call) => call.cmd === "save_public_product_profile" || call.cmd === "open_coremail_login_webview");
    expect(afterOpen.map((call) => call.cmd)).toEqual([
      "save_public_product_profile",
      "open_coremail_login_webview",
    ]);
    expect(afterOpen[0].args).toEqual({ webmailUrl: targetUrl, email: "alice@example.com" });
    expect(afterOpen[1].args).toEqual({ coremailUrl: targetUrl, accountEmail: "alice@example.com" });

    const harvestBtn = container.querySelector('[data-testid="native-login-harvest-btn"]') as HTMLButtonElement;
    await act(async () => {
      harvestBtn.click();
    });
    const commandsAfterHarvest = calls.map((call) => call.cmd).filter((cmd) =>
      cmd === "save_public_product_profile"
      || cmd === "open_coremail_login_webview"
      || cmd === "harvest_native_login_from_auth_window",
    );
    expect(commandsAfterHarvest).toEqual([
      "save_public_product_profile",
      "open_coremail_login_webview",
      "save_public_product_profile",
      "harvest_native_login_from_auth_window",
    ]);
    expect(container.querySelector('[data-testid="standalone-native-login-banner"]')).toBeNull();

    await act(async () => root.unmount());
  });

  it("blocks the native login window when writing the public product profile fails", async () => {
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
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_runtime_status") return needsLoginSnap;
      if (cmd === "save_public_product_profile") throw new Error("PROFILE_WRITE_FAILED: disk full");
      if (cmd === "open_coremail_login_webview") return null;
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });
    const urlInput = container.querySelector('[data-testid="native-login-url-input"]') as HTMLInputElement;
    const emailInput = container.querySelector('[data-testid="native-login-email-input"]') as HTMLInputElement;
    const openBtn = container.querySelector('[data-testid="native-login-open-btn"]') as HTMLButtonElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      nativeSetter?.call(urlInput, ["https", "mail.corp.local/coremail/index.jsp"].join("://"));
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
      nativeSetter?.call(emailInput, "alice@example.com");
      emailInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      openBtn.click();
    });

    expect(invokeMock).toHaveBeenCalledWith("save_public_product_profile", {
      webmailUrl: ["https", "mail.corp.local/coremail/index.jsp"].join("://"),
      email: "alice@example.com",
    });
    expect(invokeMock).not.toHaveBeenCalledWith("open_coremail_login_webview", expect.anything());
    expect(container.querySelector('[data-testid="native-login-feedback"]')?.textContent)
      .toContain("PROFILE_WRITE_FAILED");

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

  it("states the one-time relogin and shows the legacy data preview before confirmation", async () => {
    const initialSnap: DesktopRuntimeSnapshot = {
      phase: "needs_legacy_migration",
      dataDir: "/Users/test/.zymail",
      holder: null,
      webuiPort: null,
      webuiOrigin: null,
      canonicalAccountEmail: null,
      keychainDegraded: false,
      keychainRotated: false,
      legacyService: {
        kind: "macos_launch_agent",
        descriptor: "/Users/test/Library/LaunchAgents/com.zymail.webui.plist",
        active: true,
      },
      legacyTakeover: {
        service: {
          kind: "macos_launch_agent",
          descriptor: "/Users/test/Library/LaunchAgents/com.zymail.webui.plist",
          active: true,
        },
        dataRoot: "/Users/test/.zymail",
        schemaVersion: 2,
        counts: { emails: 3, attachments: 2, pipelineCursors: 1 },
        legacyDataRoot: "/Users/test/.coremail-local",
        anchor: null,
        plaintextSessionPresent: true,
        requiresRelogin: true,
      },
      lastError: null,
    };
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_runtime_status") return initialSnap;
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });

    const notice = container.querySelector('[data-testid="legacy-relogin-notice"]');
    expect(notice?.textContent).toContain("首次启动需重新登录一次");
    expect(notice?.textContent).toContain("api-session.json");
    const details = container.querySelector('[data-testid="legacy-takeover-details"]');
    expect(details?.textContent).toContain("邮件 3 条、附件 2 条、游标 1 条");
    expect(details?.textContent).toContain("/Users/test/.coremail-local");
    expect(container.querySelector('[data-testid="legacy-migration-confirm"]')?.textContent).toContain(
      "停止旧服务并原地接管",
    );
    expect(container.querySelector('[data-testid="legacy-migration-export-diagnostics"]')).not.toBeNull();

    await act(async () => root.unmount());
  });

  it("offers retry takeover and sanitized diagnostics after a post-stop failure", async () => {
    const preview = {
      service: {
        kind: "macos_launch_agent" as const,
        descriptor: "/Users/test/Library/LaunchAgents/com.zymail.webui.plist",
        active: true,
      },
      dataRoot: "/Users/test/.zymail",
      schemaVersion: 2,
      counts: { emails: 3, attachments: 2, pipelineCursors: 1 },
      legacyDataRoot: null,
      anchor: null,
      plaintextSessionPresent: true,
      requiresRelogin: true,
    };
    const initialSnap: DesktopRuntimeSnapshot = {
      phase: "needs_legacy_migration",
      dataDir: "/Users/test/.zymail",
      holder: null,
      webuiPort: null,
      webuiOrigin: null,
      canonicalAccountEmail: null,
      keychainDegraded: false,
      keychainRotated: false,
      legacyService: preview.service,
      legacyTakeover: preview,
      lastError: null,
    };
    const failedSnap: DesktopRuntimeSnapshot = {
      phase: "legacy_takeover_failed",
      dataDir: "/Users/test/.zymail",
      holder: null,
      webuiPort: null,
      webuiOrigin: null,
      canonicalAccountEmail: null,
      keychainDegraded: false,
      keychainRotated: false,
      legacyService: preview.service,
      legacyTakeover: preview,
      lastError: "Failed to stop legacy service: simulated bootout failure",
    };
    const recoveredSnap: DesktopRuntimeSnapshot = {
      ...failedSnap,
      phase: "needs_login",
      legacyService: null,
      legacyTakeover: null,
      lastError: null,
    };
    let confirmCalls = 0;
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_runtime_status") return initialSnap;
      if (cmd === "export_sanitized_diagnostics") {
        return "/Users/test/.zymail/logs/desktop-diagnostics-sanitized.log";
      }
      if (cmd === "confirm_legacy_cli_takeover") {
        confirmCalls += 1;
        if (confirmCalls === 1) {
          return {
            outcome: { stop_failed: { error: "simulated bootout failure" } },
            runtime: failedSnap,
          };
        }
        return { outcome: { taken_over_in_place: { schema_version: 2 } }, runtime: recoveredSnap };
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
    const firstConfirm = container.querySelector(
      '[data-testid="legacy-migration-confirm"]',
    ) as HTMLButtonElement;
    await act(async () => {
      firstConfirm.click();
    });
    expect(confirmCalls).toBe(1);
    expect(container.querySelector('[data-testid="legacy-migration-title"]')?.textContent).toContain(
      "旧版服务接管未完成",
    );
    expect(container.querySelector('[data-testid="legacy-migration-error"]')?.textContent).toContain(
      "simulated bootout failure",
    );
    expect(container.querySelector('[data-testid="legacy-migration-confirm"]')?.textContent).toContain(
      "重试接管",
    );
    expect(container.querySelector('[data-testid="legacy-migration-cancel"]')).toBeNull();

    const exportBtn = container.querySelector(
      '[data-testid="legacy-migration-export-diagnostics"]',
    ) as HTMLButtonElement;
    await act(async () => {
      exportBtn.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("export_sanitized_diagnostics", undefined);
    expect(container.querySelector('[data-testid="legacy-migration-feedback"]')?.textContent).toContain(
      "desktop-diagnostics-sanitized.log",
    );

    const retryBtn = container.querySelector(
      '[data-testid="legacy-migration-confirm"]',
    ) as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    expect(confirmCalls).toBe(2);
    expect(invokeMock).toHaveBeenCalledWith("confirm_legacy_cli_takeover", { confirm: true });
    expect(container.querySelector('[data-testid="legacy-cli-migration-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="standalone-native-login-banner"]')).not.toBeNull();

    await act(async () => root.unmount());
  });

  it("uses the built-in Webmail URL and @suffix and only asks for the account name", async () => {
    const needsLoginSnap: DesktopRuntimeSnapshot = {
      phase: "needs_login",
      dataDir: "/Users/test/.zymail",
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
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_desktop_runtime_status") return needsLoginSnap;
      if (cmd === "save_public_product_profile") {
        return {
          status: "created",
          profilePath: "/Users/test/.zymail/policies/product-profile.json",
          webmailUrl: args?.webmailUrl,
          coremailApiBase: "https://mail.example.com/coremail",
          profileId: "public-onboarding",
        };
      }
      if (cmd === "open_coremail_login_webview") return null;
      if (cmd === "harvest_native_login_from_auth_window") return readySnap;
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <StandaloneDesktopStatusBanner
          surfaceOverride={standaloneSurface}
          orgMailDefaults={{ webmailUrl: "https://mail.example.com/", emailSuffix: "example.com" }}
        />,
      );
    });

    // The fixed server address and @suffix are built in: no URL field, no suffix typing.
    expect(container.querySelector('[data-testid="native-login-url-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="native-login-email-suffix"]')?.textContent).toBe(
      "@example.com",
    );
    expect(container.querySelector('[data-testid="native-login-builtin-defaults"]')?.textContent).toContain(
      "https://mail.example.com/",
    );
    expect(container.querySelector('[data-testid="native-login-onboarding-hint"]')?.textContent).toContain(
      "已内置",
    );

    const emailInput = container.querySelector('[data-testid="native-login-email-input"]') as HTMLInputElement;
    const openBtn = container.querySelector('[data-testid="native-login-open-btn"]') as HTMLButtonElement;
    const harvestBtn = container.querySelector('[data-testid="native-login-harvest-btn"]') as HTMLButtonElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;

    await act(async () => {
      nativeSetter?.call(emailInput, "alice");
      emailInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      openBtn.click();
    });

    expect(invokeMock).toHaveBeenCalledWith("save_public_product_profile", {
      webmailUrl: "https://mail.example.com/",
      email: "alice@example.com",
    });
    expect(invokeMock).toHaveBeenCalledWith("open_coremail_login_webview", {
      coremailUrl: "https://mail.example.com/",
      accountEmail: "alice@example.com",
    });

    await act(async () => {
      harvestBtn.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("harvest_native_login_from_auth_window", {
      payload: {
        canonicalAccountEmail: "alice@example.com",
        expectedCoremailUrl: "https://mail.example.com/",
        auth: null,
      },
    });

    await act(async () => root.unmount());
  });

  it("prefills only the local part for a returning user when the suffix is built in", async () => {
    const needsLoginSnap: DesktopRuntimeSnapshot = {
      phase: "needs_login",
      dataDir: "/Users/test/.zymail",
      holder: "coremail-standalone",
      webuiPort: 18423,
      webuiOrigin: null,
      canonicalAccountEmail: "bob@example.com",
      keychainDegraded: false,
      keychainRotated: false,
      legacyService: null,
      lastError: null,
    };
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_runtime_status") return needsLoginSnap;
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <StandaloneDesktopStatusBanner
          surfaceOverride={standaloneSurface}
          orgMailDefaults={{ webmailUrl: "https://mail.example.com/", emailSuffix: "example.com" }}
        />,
      );
    });

    const emailInput = container.querySelector('[data-testid="native-login-email-input"]') as HTMLInputElement;
    expect(emailInput.value).toBe("bob");
    expect(container.querySelector('[data-testid="native-login-email-suffix"]')?.textContent).toBe(
      "@example.com",
    );
    expect(container.querySelector('[data-testid="native-login-url-input"]')).toBeNull();

    await act(async () => root.unmount());
  });

  it("associates login labels, auto-focuses the first empty field, and submits through the form", async () => {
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
    const targetUrl = ["https", "mail.corp.local/coremail/index.jsp"].join("://");
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_desktop_runtime_status") return needsLoginSnap;
      if (cmd === "save_public_product_profile") {
        return {
          status: "created",
          profilePath: "/Users/test/.coremail-local/policies/product-profile.json",
          webmailUrl: args?.webmailUrl,
          coremailApiBase: "https://mail.corp.local/coremail",
          profileId: "public-onboarding",
        };
      }
      if (cmd === "open_coremail_login_webview") return null;
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const urlInput = container.querySelector('[data-testid="native-login-url-input"]') as HTMLInputElement;
    const emailInput = container.querySelector('[data-testid="native-login-email-input"]') as HTMLInputElement;
    const labels = Array.from(container.querySelectorAll<HTMLLabelElement>("label.zm-desktop-field-label"));
    expect(labels.map((label) => label.control)).toEqual([urlInput, emailInput]);
    expect(document.activeElement).toBe(urlInput);

    const form = container.querySelector("form.zm-desktop-form") as HTMLFormElement;
    expect(form).not.toBeNull();
    expect(container.querySelector('[data-testid="native-login-open-btn"]')?.getAttribute("type")).toBe("submit");

    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      nativeSetter?.call(urlInput, targetUrl);
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
      nativeSetter?.call(emailInput, "alice@example.com");
      emailInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const submitEvent = new Event("submit", { bubbles: true, cancelable: true });
    await act(async () => {
      form.dispatchEvent(submitEvent);
    });
    expect(submitEvent.defaultPrevented).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("save_public_product_profile", {
      webmailUrl: targetUrl,
      email: "alice@example.com",
    });
    expect(invokeMock).toHaveBeenCalledWith("open_coremail_login_webview", {
      coremailUrl: targetUrl,
      accountEmail: "alice@example.com",
    });

    await act(async () => root.unmount());
  });

  it("shows App-managed integration conflicts without blocking the mailbox and retries safely", async () => {
    const readySnap: DesktopRuntimeSnapshot = {
      phase: "ready",
      dataDir: "/Users/test/.coremail-local",
      holder: "coremail-standalone",
      webuiPort: 18423,
      webuiOrigin: null,
      canonicalAccountEmail: "alice@example.com",
      keychainDegraded: false,
      keychainRotated: false,
      legacyService: null,
      lastError: null,
    };
    const conflicted = {
      schemaVersion: 1,
      appVersion: "2.0.6",
      status: "attention" as const,
      checkedAtEpochSeconds: 1,
      cli: {
        status: "attention",
        state: "conflict",
        wrapperPath: "/Users/test/.local/bin/zy-mail",
        inPath: true,
        pathIntegration: "not_run",
        code: "CLI_WRAPPER_CONFLICT",
      },
      skills: { status: "unchanged", code: "SKILL_ALREADY_CURRENT", hosts: [], unchanged: ["codex"], skippedHosts: [] },
      dshPlugin: { status: "unchanged", code: "DSH_PLUGIN_CURRENT", profiles: ["desktop"], hostActivation: "unverified" },
      hostActivation: "unverified",
    };
    const repaired = {
      ...conflicted,
      status: "ready" as const,
      cli: {
        ...conflicted.cli,
        status: "ready",
        state: "installed",
        pathIntegration: "updated",
        code: undefined,
      },
    };
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_runtime_status") return readySnap;
      if (cmd === "get_desktop_integration_status") return conflicted;
      if (cmd === "retry_desktop_integration") return repaired;
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });

    const banner = container.querySelector('[data-testid="desktop-integration-status-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("原文件已保留，未覆盖");
    expect(banner?.textContent).toContain("CLI_WRAPPER_CONFLICT");

    const retry = container.querySelector('[data-testid="desktop-integration-retry-btn"]') as HTMLButtonElement;
    await act(async () => {
      retry.click();
    });

    expect(invokeMock).toHaveBeenCalledWith("retry_desktop_integration", undefined);
    expect(container.querySelector('[data-testid="desktop-integration-status-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="desktop-integration-ready-banner"]')?.textContent)
      .toContain("完整重启后加载新版本");

    await act(async () => root.unmount());
  });

  it("arbitrates integration issue above keychain warning and cascades once ready", async () => {
    const readySnap: DesktopRuntimeSnapshot = {
      phase: "ready",
      dataDir: "/Users/test/.coremail-local",
      holder: "coremail-standalone",
      webuiPort: 18423,
      webuiOrigin: null,
      canonicalAccountEmail: "alice@example.com",
      keychainDegraded: true,
      keychainRotated: false,
      legacyService: null,
      lastError: null,
    };
    const conflicted = {
      schemaVersion: 1,
      appVersion: "2.3.0",
      status: "attention" as const,
      checkedAtEpochSeconds: 1,
      cli: {
        status: "attention",
        state: "conflict",
        wrapperPath: "/Users/test/.local/bin/zy-mail",
        inPath: true,
        pathIntegration: "not_run",
        code: "CLI_WRAPPER_CONFLICT",
      },
      skills: { status: "unchanged", code: "SKILL_ALREADY_CURRENT", hosts: [], unchanged: ["codex"], skippedHosts: [] },
      dshPlugin: { status: "unchanged", code: "DSH_PLUGIN_CURRENT", profiles: ["desktop"], hostActivation: "unverified" },
      hostActivation: "unverified",
    };
    const resolved = {
      ...conflicted,
      status: "ready" as const,
      cli: { ...conflicted.cli, status: "ready", state: "installed", pathIntegration: "updated", code: undefined },
    };
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_runtime_status") return readySnap;
      if (cmd === "get_desktop_integration_status") return conflicted;
      if (cmd === "retry_desktop_integration") return resolved;
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });

    expect(container.querySelectorAll(".zm-desktop-card")).toHaveLength(1);
    expect(container.querySelector('[data-testid="desktop-integration-status-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="keychain-degraded-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="desktop-banner-queue-badge"]')?.textContent).toBe("+1");

    await act(async () => {
      (container.querySelector('[data-testid="desktop-integration-retry-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelectorAll(".zm-desktop-card")).toHaveLength(1);
    expect(container.querySelector('[data-testid="desktop-integration-ready-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="keychain-degraded-banner"]')).toBeNull();

    await act(async () => {
      (container.querySelector('[data-testid="desktop-integration-dismiss-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelectorAll(".zm-desktop-card")).toHaveLength(1);
    expect(container.querySelector('[data-testid="keychain-degraded-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="desktop-banner-queue-badge"]')).toBeNull();

    await act(async () => root.unmount());
  });

  it("renders three explicit onboarding steps including 本地就绪", async () => {
    const needsLoginSnap: DesktopRuntimeSnapshot = {
      phase: "needs_login",
      dataDir: "/Users/test/.coremail-local",
      holder: "coremail-standalone",
      webuiPort: null,
      webuiOrigin: null,
      canonicalAccountEmail: null,
      keychainDegraded: false,
      keychainRotated: false,
      legacyService: null,
      lastError: null,
    };
    const invokeMock = vi.fn(async (cmd: string) => (cmd === "get_desktop_runtime_status" ? needsLoginSnap : null));
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });

    const steps = Array.from(container.querySelectorAll(".zm-desktop-step"));
    expect(steps).toHaveLength(3);
    expect(steps.map((el) => el.textContent?.trim())).toEqual([
      "1邮箱配置",
      "2原生窗口登录",
      "3本地就绪",
    ]);
    expect(container.querySelector('[data-testid="native-login-keychain-note"]')?.textContent).toContain("系统钥匙串");

    await act(async () => root.unmount());
  });

  it("shows read-only offline cache note for returning users when session expired", async () => {
    const returningSnap = {
      phase: "needs_login",
      holder: "coremail-standalone",
      webuiPort: null,
      webuiOrigin: null,
      canonicalAccountEmail: "alice@example.com",
      savedCoremailUrl: "https://mail.example.com",
      keychainDegraded: false,
      keychainRotated: false,
      legacyService: null,
      lastError: null,
    };
    const invokeMock = vi.fn(async (cmd: string) => (cmd === "get_desktop_runtime_status" ? returningSnap : null));
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<StandaloneDesktopStatusBanner surfaceOverride={standaloneSurface} />);
    });

    expect(container.textContent).toContain("仍可只读浏览");
    expect(container.querySelector('[data-testid="native-login-keychain-note"]')?.textContent).toContain("系统钥匙串");

    await act(async () => root.unmount());
  });
});
