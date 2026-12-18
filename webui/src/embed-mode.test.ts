import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSidebarPreference,
  DSH_PROTOCOL,
  getEmbedMode,
  initEmbedMode,
  installDshSyncListener,
  isDshChatBridgeReady,
  normalizeDshSyncPayload,
  parseEmbedMode,
  postToDshParent,
  readSidebarPreference,
  resetEmbedModeCacheForTests,
  resolveAppPath,
  setDshChatBridgeReadyForTests,
  subscribeDshChatBridgeReady,
  writeSidebarPreference,
} from "./embed-mode";

describe("embed-mode", () => {
  beforeEach(() => {
    resetEmbedModeCacheForTests();
    document.documentElement.removeAttribute("data-embed");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.style.removeProperty("--embed-top-clearance");
    if (typeof window.localStorage?.getItem !== "function") {
      const store = new Map<string, string>();
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, String(value));
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        clear: () => {
          store.clear();
        },
      });
    } else {
      window.localStorage.clear();
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetEmbedModeCacheForTests();
    document.documentElement.removeAttribute("data-embed");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.style.removeProperty("--embed-top-clearance");
  });

  it("parses embed mode from search query safely", () => {
    expect(parseEmbedMode("?embed=dsh")).toBe("dsh");
    expect(parseEmbedMode("?embed=desktop")).toBe("desktop");
    expect(parseEmbedMode("?embed=unknown")).toBe("web");
    expect(parseEmbedMode("")).toBe("web");
  });

  it("initializes data-embed attribute on documentElement and resolves app paths", () => {
    window.history.replaceState({}, "", "/?embed=dsh");
    expect(initEmbedMode()).toBe("dsh");
    expect(getEmbedMode()).toBe("dsh");
    expect(document.documentElement.dataset.embed).toBe("dsh");
    expect(resolveAppPath("/api/events")).toBe("/api/events");

    resetEmbedModeCacheForTests();
    window.history.replaceState({}, "", "/api/dsh-mail/app/?embed=dsh");
    expect(initEmbedMode()).toBe("dsh");
    expect(resolveAppPath("/api/events")).toBe("/api/dsh-mail/app/api/events");

    resetEmbedModeCacheForTests();
    window.history.replaceState({}, "", "/");
    expect(initEmbedMode()).toBe("web");
    expect(document.documentElement.dataset.embed).toBe("web");
  });

  it("persists and clears sidebar preference per embed mode", () => {
    expect(readSidebarPreference("dsh")).toBeNull();
    writeSidebarPreference("dsh", true);
    expect(readSidebarPreference("dsh")).toBe(true);
    expect(readSidebarPreference("web")).toBeNull();

    writeSidebarPreference("web", false);
    expect(readSidebarPreference("web")).toBe(false);

    clearSidebarPreference("dsh");
    expect(readSidebarPreference("dsh")).toBeNull();
    expect(readSidebarPreference("web")).toBe(false);
  });

  it("notifies subscribers when DSH chat bridge readiness changes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDshChatBridgeReady(listener);

    expect(isDshChatBridgeReady()).toBe(false);
    setDshChatBridgeReadyForTests(true);
    expect(isDshChatBridgeReady()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    setDshChatBridgeReadyForTests(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("normalizes DSH sync payloads with bounds and filters invalid messages", () => {
    expect(normalizeDshSyncPayload(null)).toBeNull();
    expect(normalizeDshSyncPayload([])).toBeNull();
    expect(normalizeDshSyncPayload({ protocol: "other", type: "sync" })).toBeNull();
    expect(
      normalizeDshSyncPayload({
        protocol: DSH_PROTOCOL,
        type: "sync",
        theme: "sepia",
        locale: "  ",
        topClearancePx: 999,
        hostSidebarCollapsed: "yes",
      }),
    ).toEqual({
      theme: null,
      locale: null,
      topClearancePx: 0,
      hostSidebarCollapsed: false,
      agentHandoff: false,
    });
    expect(
      normalizeDshSyncPayload({
        protocol: DSH_PROTOCOL,
        type: "sync",
        topClearancePx: -5,
      })?.topClearancePx,
    ).toBe(0);
    expect(
      normalizeDshSyncPayload({
        protocol: DSH_PROTOCOL,
        type: "sync",
        theme: "dark",
        topClearancePx: 44,
        hostSidebarCollapsed: true,
        capabilities: { agentHandoff: true },
      }),
    ).toEqual({
      theme: "dark",
      locale: null,
      topClearancePx: 44,
      hostSidebarCollapsed: true,
      agentHandoff: true,
    });

    window.history.replaceState({}, "", "/?embed=dsh");
    initEmbedMode();

    const postSpy = vi.fn();
    const fakeParent = { postMessage: postSpy } as unknown as Window;
    const otherSource = {} as Window;
    vi.spyOn(window, "top", "get").mockReturnValue(fakeParent);
    vi.spyOn(window, "parent", "get").mockReturnValue(fakeParent);

    const onSync = vi.fn();
    const cleanup = installDshSyncListener({ onSync });

    // Ignore wrong origin and wrong source
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://evil.invalid",
        source: fakeParent,
        data: { protocol: DSH_PROTOCOL, type: "sync", capabilities: { agentHandoff: true } },
      }),
    );
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        source: otherSource,
        data: { protocol: DSH_PROTOCOL, type: "sync", capabilities: { agentHandoff: true } },
      }),
    );
    expect(onSync).not.toHaveBeenCalled();

    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        source: fakeParent,
        data: {
          protocol: DSH_PROTOCOL,
          type: "sync",
          theme: "light",
          topClearancePx: 32,
          hostSidebarCollapsed: true,
          capabilities: { agentHandoff: true },
        },
      }),
    );

    expect(onSync).toHaveBeenCalledWith({
      theme: "light",
      locale: null,
      topClearancePx: 32,
      hostSidebarCollapsed: true,
      agentHandoff: true,
    });
    expect(document.documentElement.style.getPropertyValue("--embed-top-clearance")).toBe("32px");
    expect(isDshChatBridgeReady()).toBe(true);

    expect(postToDshParent({ type: "ready" })).toBe(true);
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        protocol: DSH_PROTOCOL,
        type: "ready",
      }),
      window.location.origin,
    );

    cleanup();
    expect(isDshChatBridgeReady()).toBe(false);
  });
});
