import { afterEach, describe, expect, it, vi } from "vitest";
import {
  completeNativeLogin,
  confirmLegacyCliTakeover,
  dismissNativeNotifications,
  enterDesktopWebui,
  exportDesktopDiagnostics,
  fallbackRuntimeSurface,
  fetchDesktopIntegrationStatus,
  fetchDesktopRuntimeStatus,
  harvestNativeLoginFromAuthWindow,
  isTauriBootstrapOrigin,
  isTauriShellOrigin,
  loadRuntimeSurface,
  normalizeRuntimeSurface,
  openCoremailLoginWebview,
  quickLookLocalFile,
  readDroppedAttachment,
  resetRuntimeSurfaceCacheForTests,
  restartToApplyDesktopUpdate,
  revealDownloadedFile,
  retryDesktopIntegration,
  savePublicProductProfile,
  checkDesktopUpdate,
  fetchDesktopUpdateStatus,
  setDesktopBadgeMode,
  setDesktopDndUntil,
  setDesktopNotificationPrivacyMode,
  subscribeDesktopFileDrag,
  subscribeDesktopUpdateState,
  subscribeDownloadFinished,
  subscribeTrayCommand,
  syncDesktopBadge,
  updateDesktopPreference,
} from "../hostSurface";

describe("hostSurface", () => {
  afterEach(() => {
    resetRuntimeSurfaceCacheForTests();
    window.history.replaceState({}, "", "/");
    delete (window as unknown as Record<string, unknown>).__TAURI__;
  });

  it("normalizes standalone-desktop capabilities from /api/runtime/surface", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        surface: "standalone-desktop",
        holder: "coremail-standalone",
        desktopCapabilities: {
          tray: true,
          autostart: true,
          nativeNotifications: true,
          diagnosticExport: true,
        },
        playwrightDisabled: true,
      }),
    });

    const info = await loadRuntimeSurface({ fetchImpl: fetchMock as unknown as typeof fetch, force: true });
    expect(info.surface).toBe("standalone-desktop");
    expect(info.holder).toBe("coremail-standalone");
    expect(info.desktopCapabilities.tray).toBe(true);
    expect(info.desktopCapabilities.autostart).toBe(true);
  });

  it("strips desktop capabilities from browser-cli even if server sends true", () => {
    const info = normalizeRuntimeSurface({
      surface: "browser-cli",
      holder: null,
      desktopCapabilities: {
        tray: true,
        autostart: true,
        nativeNotifications: true,
        diagnosticExport: true,
      },
    });
    expect(info.surface).toBe("browser-cli");
    expect(info.desktopCapabilities.tray).toBe(false);
    expect(info.desktopCapabilities.autostart).toBe(false);
    expect(info.desktopCapabilities.nativeNotifications).toBe(false);
  });

  it("falls back safely to browser-cli on fetch failure (never standalone-desktop)", async () => {
    expect(fallbackRuntimeSurface().surface).toBe("browser-cli");

    const fetchFail = vi.fn().mockRejectedValue(new Error("network down"));
    const info = await loadRuntimeSurface({ fetchImpl: fetchFail as unknown as typeof fetch, force: true });
    expect(info.surface).toBe("browser-cli");
    expect(info.desktopCapabilities.tray).toBe(false);
  });

  it("invokes Tauri desktop commands ONLY on standalone-desktop and blocks browser-cli", async () => {
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => ({ cmd, args }));
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli", holder: null });
    expect(await fetchDesktopRuntimeStatus(browserSurface)).toBeNull();
    expect(await confirmLegacyCliTakeover(true, browserSurface)).toBeNull();
    expect(await updateDesktopPreference("autostart", true, browserSurface)).toBeNull();
    expect(await exportDesktopDiagnostics(browserSurface)).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    const standaloneSurface = normalizeRuntimeSurface({
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: {
        tray: true,
        autostart: true,
        nativeNotifications: true,
        diagnosticExport: true,
      },
    });

    await fetchDesktopRuntimeStatus(standaloneSurface);
    await confirmLegacyCliTakeover(true, standaloneSurface);
    await updateDesktopPreference("autostart", true, standaloneSurface);
    await exportDesktopDiagnostics(standaloneSurface);

    expect(invokeMock).toHaveBeenNthCalledWith(1, "get_desktop_runtime_status", undefined);
    expect(invokeMock).toHaveBeenNthCalledWith(2, "confirm_legacy_cli_takeover", { confirm: true });
    expect(invokeMock).toHaveBeenNthCalledWith(3, "set_autostart_enabled", { enabled: true });
    expect(invokeMock).toHaveBeenNthCalledWith(4, "export_sanitized_diagnostics", undefined);
  });

  it("asks the native shell to enter the desktop WebUI bootstrap entry only on standalone-desktop", async () => {
    const invokeMock = vi.fn(async (cmd: string) => cmd === "enter_desktop_webui");
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli", holder: null });
    expect(await enterDesktopWebui(browserSurface)).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    const standaloneSurface = normalizeRuntimeSurface({
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: {
        tray: true,
        autostart: true,
        nativeNotifications: true,
        diagnosticExport: true,
      },
    });
    expect(await enterDesktopWebui(standaloneSurface)).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("enter_desktop_webui", undefined);
  });

  it("gates native preference, badge, notification and file bridge commands", async () => {
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => ({ cmd, args }));
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };
    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli" });
    const standaloneSurface = normalizeRuntimeSurface({ surface: "standalone-desktop" });

    expect(await setDesktopBadgeMode("all_unread", browserSurface)).toBeNull();
    expect(await setDesktopNotificationPrivacyMode("minimal", browserSurface)).toBeNull();
    expect(await setDesktopDndUntil(1234, browserSurface)).toBeNull();
    expect(
      await syncDesktopBadge(
        { unreadPriority: 2, unreadTotal: 9, awaitingApprovals: 1 },
        browserSurface,
      ),
    ).toBeNull();
    expect(await dismissNativeNotifications(["mail-1"], browserSurface)).toBeNull();
    expect(await revealDownloadedFile("/tmp/a.pdf", browserSurface)).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    await setDesktopBadgeMode("all_unread", standaloneSurface);
    await setDesktopNotificationPrivacyMode("minimal", standaloneSurface);
    await setDesktopDndUntil(1234, standaloneSurface);
    await syncDesktopBadge(
      { unreadPriority: 2, unreadTotal: 9, awaitingApprovals: 1 },
      standaloneSurface,
    );
    await dismissNativeNotifications(["mail-1"], standaloneSurface);
    await revealDownloadedFile("/tmp/a.pdf", standaloneSurface);

    expect(invokeMock).toHaveBeenNthCalledWith(1, "set_badge_mode", { mode: "all_unread" });
    expect(invokeMock).toHaveBeenNthCalledWith(2, "set_notification_privacy_mode", {
      mode: "minimal",
    });
    expect(invokeMock).toHaveBeenNthCalledWith(3, "set_dnd_until", { epochMs: 1234 });
    expect(invokeMock).toHaveBeenNthCalledWith(4, "sync_desktop_badge", {
      unreadPriority: 2,
      unreadTotal: 9,
      awaitingApprovals: 1,
    });
    expect(invokeMock).toHaveBeenNthCalledWith(5, "dismiss_native_notifications", {
      keys: ["mail-1"],
    });
    expect(invokeMock).toHaveBeenNthCalledWith(6, "reveal_downloaded_file", {
      path: "/tmp/a.pdf",
    });
  });

  it("reads and retries App integration status only on standalone-desktop", async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_integration_status") return { status: "attention" };
      if (cmd === "retry_desktop_integration") return { status: "ready" };
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };
    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli", holder: null });
    expect(await fetchDesktopIntegrationStatus(browserSurface)).toBeNull();
    expect(await retryDesktopIntegration(browserSurface)).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    const standaloneSurface = normalizeRuntimeSurface({
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: {
        tray: true,
        autostart: true,
        nativeNotifications: true,
        diagnosticExport: true,
      },
    });
    expect(await fetchDesktopIntegrationStatus(standaloneSurface)).toEqual({ status: "attention" });
    expect(await retryDesktopIntegration(standaloneSurface)).toEqual({ status: "ready" });
    expect(invokeMock).toHaveBeenNthCalledWith(1, "get_desktop_integration_status", undefined);
    expect(invokeMock).toHaveBeenNthCalledWith(2, "retry_desktop_integration", undefined);
  });

  it("subscribes to bounded tray commands only on the standalone desktop surface", async () => {
    const handlers: Array<(event: { payload?: unknown }) => void> = [];
    const unlisten = vi.fn();
    const listen = vi.fn(async (name: string, cb: (event: { payload?: unknown }) => void) => {
      expect(name).toBe("zymail://tray-command");
      handlers.push(cb);
      return unlisten;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: vi.fn() },
      event: { listen },
    };
    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli" });
    subscribeTrayCommand(vi.fn(), browserSurface);
    expect(listen).not.toHaveBeenCalled();

    const received: unknown[] = [];
    const stop = subscribeTrayCommand((event) => received.push(event), {
      ...browserSurface,
      surface: "standalone-desktop",
    });
    await Promise.resolve();
    handlers[0]?.({ payload: { schemaVersion: 1, action: "sync_inbox" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "open_settings" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "open_plan_today" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "open_daily_report" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "open_onboarding" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "open_hotkeys" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "print_current" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "toggle_split" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "mail_reply" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "mail_reply_all" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "mail_forward" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "mail_mark_handled" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "mail_snooze" } });
    handlers[0]?.({ payload: { schemaVersion: 1, action: "navigate:drafts" } });
    handlers[0]?.({ payload: { schemaVersion: 2, action: "sync_inbox" } });
    expect(received).toEqual([
      { schemaVersion: 1, action: "sync_inbox" },
      { schemaVersion: 1, action: "open_settings" },
      { schemaVersion: 1, action: "open_plan_today" },
      { schemaVersion: 1, action: "open_daily_report" },
      { schemaVersion: 1, action: "open_onboarding" },
      { schemaVersion: 1, action: "open_hotkeys" },
      { schemaVersion: 1, action: "print_current" },
      { schemaVersion: 1, action: "toggle_split" },
      { schemaVersion: 1, action: "mail_reply" },
      { schemaVersion: 1, action: "mail_reply_all" },
      { schemaVersion: 1, action: "mail_forward" },
      { schemaVersion: 1, action: "mail_mark_handled" },
      { schemaVersion: 1, action: "mail_snooze" },
      { schemaVersion: 1, action: "navigate:drafts" },
    ]);
    stop();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("subscribes to bounded download completion events only for the desktop surface", async () => {
    const handlers: Array<(event: { payload?: unknown }) => void> = [];
    const unlisten = vi.fn();
    const listen = vi.fn(async (name: string, cb: (event: { payload?: unknown }) => void) => {
      expect(name).toBe("zymail://download-finished");
      handlers.push(cb);
      return unlisten;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: vi.fn() },
      event: { listen },
    };
    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli" });
    expect(subscribeDownloadFinished(vi.fn(), browserSurface)).toBeTypeOf("function");
    expect(listen).not.toHaveBeenCalled();

    const received: unknown[] = [];
    const stop = subscribeDownloadFinished((event) => received.push(event), {
      ...browserSurface,
      surface: "standalone-desktop",
    });
    await Promise.resolve();
    expect(listen).toHaveBeenCalledOnce();
    handlers[0]?.({
      payload: {
        schemaVersion: 1,
        success: true,
        path: "/Users/tester/Downloads/report.pdf",
        fileName: "report.pdf",
      },
    });
    expect(received).toEqual([
      {
        schemaVersion: 1,
        success: true,
        path: "/Users/tester/Downloads/report.pdf",
        fileName: "report.pdf",
      },
    ]);
    stop();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("gates openCoremailLoginWebview and completeNativeLogin strictly to standalone-desktop", async () => {
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => ({ cmd, args }));
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const origin = ["https", "mail.example.com"].join("://");
    const loginPayload = {
      canonicalAccountEmail: "alice@example.com",
      expectedCoremailUrl: `${origin}/coremail/index.jsp`,
      sid: "SID-123",
      cookieString: "Coremail.sid=SID-123",
      auth: null,
      finalUrl: `${origin}/coremail/XT5/index.jsp?sid=SID-123`,
    };

    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli" });
    expect(await openCoremailLoginWebview(origin, browserSurface)).toBeNull();
    expect(await completeNativeLogin(loginPayload, browserSurface)).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    const standaloneSurface = normalizeRuntimeSurface({
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: {
        tray: true,
        autostart: true,
        nativeNotifications: true,
        diagnosticExport: true,
      },
    });
    await openCoremailLoginWebview(origin, standaloneSurface);
    await completeNativeLogin(loginPayload, standaloneSurface);

    expect(invokeMock).toHaveBeenNthCalledWith(1, "open_coremail_login_webview", {
      coremailUrl: origin,
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, "complete_native_login", {
      payload: loginPayload,
    });

    const harvestPayload = {
      canonicalAccountEmail: "alice@example.com",
      expectedCoremailUrl: `${origin}/coremail/index.jsp`,
      auth: null,
    };
    expect(await harvestNativeLoginFromAuthWindow(harvestPayload, browserSurface)).toBeNull();
    await harvestNativeLoginFromAuthWindow(harvestPayload, standaloneSurface);
    expect(invokeMock).toHaveBeenNthCalledWith(3, "harvest_native_login_from_auth_window", {
      payload: harvestPayload,
    });
  });
  it("invokes save_public_product_profile only on standalone-desktop with trimmed inputs", async () => {
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => ({ cmd, args }));
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli" });
    expect(await savePublicProductProfile(" https://mail.example.com ", " a@example.com ", browserSurface)).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    const standaloneSurface = normalizeRuntimeSurface({
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: {
        tray: true,
        autostart: true,
        nativeNotifications: true,
        diagnosticExport: true,
      },
    });
    await savePublicProductProfile(" https://mail.example.com ", " a@example.com ", standaloneSurface);
    expect(invokeMock).toHaveBeenCalledWith("save_public_product_profile", {
      webmailUrl: "https://mail.example.com",
      email: "a@example.com",
    });
  });

  it("recognizes Tauri WebView origins on macOS/Linux and Windows", () => {
    const loc = (protocol: string, hostname: string) =>
      ({ protocol, hostname }) as Pick<Location, "protocol" | "hostname">;

    expect(isTauriShellOrigin(loc("tauri:", "localhost"))).toBe(true);
    expect(isTauriShellOrigin(loc("http:", "tauri.localhost"))).toBe(true);
    expect(isTauriShellOrigin(loc("https:", "tauri.localhost"))).toBe(true);
    expect(isTauriShellOrigin(loc("http:", "127.0.0.1"))).toBe(false);
    expect(isTauriShellOrigin(loc("https:", "tauri.localhost.evil.example"))).toBe(false);
    expect(isTauriShellOrigin(null)).toBe(false);

    // The bootstrap origin additionally requires the Tauri IPC bridge.
    expect(isTauriBootstrapOrigin(loc("http:", "tauri.localhost"))).toBe(false);
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: vi.fn() } };
    expect(isTauriBootstrapOrigin(loc("http:", "tauri.localhost"))).toBe(true);
    expect(isTauriBootstrapOrigin(loc("https:", "tauri.localhost"))).toBe(true);
    expect(isTauriBootstrapOrigin(loc("tauri:", "localhost"))).toBe(true);
    expect(isTauriBootstrapOrigin(loc("http:", "127.0.0.1"))).toBe(false);
  });

  it("bridges dropped attachments, Quick Look, and drag events only on standalone-desktop", async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "read_dropped_attachment") {
        return { name: "note.txt", mimeType: "text/plain", base64Data: "aGk=", localPath: "/tmp/note.txt" };
      }
      return undefined;
    });
    const listeners = new Map<string, (e: { payload?: unknown }) => void>();
    const listen = vi.fn(async (name: string, cb: (e: { payload?: unknown }) => void) => {
      listeners.set(name, cb);
      return vi.fn();
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: invokeMock },
      event: { listen },
    };

    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli" });
    expect(await readDroppedAttachment("tok", 0, browserSurface)).toBeNull();
    expect(await quickLookLocalFile("/tmp/note.txt", browserSurface)).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    const standaloneSurface = normalizeRuntimeSurface({
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: { tray: true, autostart: true, nativeNotifications: true, diagnosticExport: true },
    });
    expect(await readDroppedAttachment("tok", 0, standaloneSurface)).toEqual({
      name: "note.txt",
      mimeType: "text/plain",
      base64Data: "aGk=",
      localPath: "/tmp/note.txt",
    });
    await quickLookLocalFile("/tmp/note.txt", standaloneSurface);
    expect(invokeMock).toHaveBeenNthCalledWith(1, "read_dropped_attachment", { token: "tok", index: 0 });
    expect(invokeMock).toHaveBeenNthCalledWith(2, "quick_look_file", { path: "/tmp/note.txt" });

    const onDragState = vi.fn();
    const onDrop = vi.fn();
    const stop = subscribeDesktopFileDrag({ onDragState, onDrop }, standaloneSurface);
    await Promise.resolve();
    listeners.get("desktop-file-drag")?.({ payload: { state: "enter" } });
    listeners.get("desktop-file-drop")?.({ payload: { token: "tok", files: [{ name: "note.txt", size: 2 }] } });
    expect(onDragState).toHaveBeenCalledWith("enter");
    expect(onDrop).toHaveBeenCalledWith({ token: "tok", files: [{ name: "note.txt", size: 2 }] });
    stop();
  });

  it("gates desktop silent updater IPC commands and event stream to standalone-desktop", async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_update_status" || cmd === "check_desktop_update") {
        return {
          schemaVersion: 1,
          phase: "ready_to_restart",
          autoUpdateEnabled: true,
          currentVersion: "2.4.2",
          targetVersion: "2.4.3",
          downloadReceivedBytes: 0,
          readyToRestart: true,
        };
      }
      return null;
    });
    const listeners = new Map<string, (e: { payload?: unknown }) => void>();
    const unlistenSpy = vi.fn();
    const delayedUnlisten: { resolve: ((fn: () => void) => void) | null } = { resolve: null };
    let delayNext = false;
    const listen = vi.fn(async (name: string, cb: (e: { payload?: unknown }) => void) => {
      listeners.set(name, cb);
      if (delayNext) {
        delayNext = false;
        return new Promise<() => void>((resolve) => {
          delayedUnlisten.resolve = resolve;
        });
      }
      return unlistenSpy;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: invokeMock },
      event: { listen },
    };

    const browserSurface = normalizeRuntimeSurface({ surface: "browser-cli" });
    expect(await fetchDesktopUpdateStatus(browserSurface)).toBeNull();
    expect(await checkDesktopUpdate({ downloadNow: true }, browserSurface)).toBeNull();
    expect(await restartToApplyDesktopUpdate(browserSurface)).toBeNull();
    expect(await updateDesktopPreference("auto_update", false, browserSurface)).toBeNull();
    const browserReady = vi.fn();
    const stopBrowser = subscribeDesktopUpdateState(vi.fn(), browserSurface, { onReady: browserReady });
    expect(browserReady).toHaveBeenCalledTimes(1);
    stopBrowser();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();

    const standaloneSurface = normalizeRuntimeSurface({
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: { tray: true, autostart: true, nativeNotifications: true, diagnosticExport: true },
    });
    await fetchDesktopUpdateStatus(standaloneSurface);
    await checkDesktopUpdate({ downloadNow: true }, standaloneSurface);
    await checkDesktopUpdate(undefined, standaloneSurface);
    await checkDesktopUpdate({ downloadNow: false }, standaloneSurface);
    await restartToApplyDesktopUpdate(standaloneSurface);
    await updateDesktopPreference("auto_update", false, standaloneSurface);
    expect(invokeMock).toHaveBeenNthCalledWith(1, "get_desktop_update_status", undefined);
    expect(invokeMock).toHaveBeenNthCalledWith(2, "check_desktop_update", { downloadNow: true });
    expect(invokeMock).toHaveBeenNthCalledWith(3, "check_desktop_update", undefined);
    expect(invokeMock).toHaveBeenNthCalledWith(4, "check_desktop_update", undefined);
    expect(invokeMock).toHaveBeenNthCalledWith(5, "restart_to_apply_desktop_update", undefined);
    expect(invokeMock).toHaveBeenNthCalledWith(6, "set_auto_update_enabled", { enabled: false });

    const seen: unknown[] = [];
    const onReady = vi.fn();
    let stop: () => void = () => {};
    await new Promise<void>((resolve) => {
      stop = subscribeDesktopUpdateState((snap) => seen.push(snap.phase), standaloneSurface, {
        onReady: () => {
          onReady();
          resolve();
        },
      });
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    listeners.get("desktop-update-state")?.({ payload: { phase: "downloading" } });
    expect(seen).toEqual(["downloading"]);
    stop();
    expect(unlistenSpy).toHaveBeenCalledTimes(1);

    // Unsubscribing before `listen()` resolves must immediately dispose the returned handle.
    delayNext = true;
    const lateUnlisten = vi.fn();
    await new Promise<void>((resolve) => {
      const stopEarly = subscribeDesktopUpdateState(vi.fn(), standaloneSurface, {
        onReady: resolve,
      });
      stopEarly();
      delayedUnlisten.resolve?.(lateUnlisten);
    });
    expect(lateUnlisten).toHaveBeenCalledTimes(1);
  });
});
