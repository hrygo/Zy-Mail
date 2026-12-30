import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSidebarPreference,
  detectDesktopPlatform,
  getEmbedMode,
  initEmbedMode,
  parseEmbedMode,
  readSidebarPreference,
  resetEmbedModeCacheForTests,
  resolveDesktopPlatform,
  writeSidebarPreference,
} from "./embed-mode";

describe("embed-mode", () => {
  beforeEach(() => {
    resetEmbedModeCacheForTests();
    document.documentElement.removeAttribute("data-embed");
    if (typeof window.localStorage?.getItem !== "function") {
      const store = new Map<string, string>();
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => { store.clear(); },
      });
    } else {
      window.localStorage.clear();
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetEmbedModeCacheForTests();
    document.documentElement.removeAttribute("data-embed");
  });

  it("parses embed mode from search query safely", () => {
    expect(parseEmbedMode("?embed=desktop")).toBe("desktop");
    expect(parseEmbedMode("?embed=unknown")).toBe("web");
    expect(parseEmbedMode("")).toBe("web");
  });

  it("initializes data-embed attribute on documentElement", () => {
    window.history.replaceState({}, "", "/?embed=desktop");
    expect(initEmbedMode()).toBe("desktop");
    expect(getEmbedMode()).toBe("desktop");
    expect(document.documentElement.dataset.embed).toBe("desktop");

    resetEmbedModeCacheForTests();
    window.history.replaceState({}, "", "/");
    expect(initEmbedMode()).toBe("web");
    expect(document.documentElement.dataset.embed).toBe("web");
  });

  it("persists and clears sidebar preference per embed mode", () => {
    expect(readSidebarPreference("desktop")).toBeNull();
    writeSidebarPreference("desktop", true);
    expect(readSidebarPreference("desktop")).toBe(true);
    expect(readSidebarPreference("web")).toBeNull();

    writeSidebarPreference("web", false);
    expect(readSidebarPreference("web")).toBe(false);

    clearSidebarPreference("desktop");
    expect(readSidebarPreference("desktop")).toBeNull();
    expect(readSidebarPreference("web")).toBe(false);
  });

  it("detects desktop platform cleanly from userAgent", () => {
    const origUa = navigator.userAgent;
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)" });
    expect(detectDesktopPlatform()).toBe("macos");
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (darwin) AppleWebKit/537.36" });
    expect(detectDesktopPlatform()).toBe("macos");
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
    expect(detectDesktopPlatform()).toBe("windows");
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: origUa });
  });

  it("prefers the desktop platform attribute published by initEmbedMode", () => {
    document.documentElement.dataset.desktopPlatform = "windows";
    try {
      expect(resolveDesktopPlatform()).toBe("windows");
    } finally {
      delete document.documentElement.dataset.desktopPlatform;
    }
  });

  it("syncs data-window-focused and dispatches focus repaint nudge on macOS focus regain", async () => {
    const origUa = navigator.userAgent;
    let focusCb: ((event: { payload: boolean }) => void) | undefined;
    const repaintListener = vi.fn();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)",
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      window: {
        getCurrentWindow: () => ({
          isFocused: async () => true,
          onFocusChanged: async (cb: (event: { payload: boolean }) => void) => {
            focusCb = cb;
            return () => {};
          },
        }),
      },
    };
    window.addEventListener("zymail:window-focus-repaint", repaintListener);
    try {
      window.history.replaceState({}, "", "/?embed=desktop");
      initEmbedMode();
      await Promise.resolve();
      expect(document.documentElement.dataset.windowFocused).toBe("true");
      focusCb?.({ payload: false });
      expect(document.documentElement.dataset.windowFocused).toBe("false");
      expect(repaintListener).not.toHaveBeenCalled();
      focusCb?.({ payload: true });
      expect(document.documentElement.dataset.windowFocused).toBe("true");
      expect(repaintListener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("zymail:window-focus-repaint", repaintListener);
      delete (window as unknown as Record<string, unknown>).__TAURI__;
      delete document.documentElement.dataset.desktopPlatform;
      delete document.documentElement.dataset.windowFocused;
      delete document.documentElement.dataset.repaintTick;
      Object.defineProperty(navigator, "userAgent", { configurable: true, value: origUa });
    }
  });
});
