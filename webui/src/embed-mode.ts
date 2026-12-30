export type EmbedMode = "desktop" | "web";
export type DesktopPlatform = "macos" | "windows" | "other";
export type WindowsBuild = "win10" | "win11";

type TauriCurrentWindow = {
  isMaximized?: () => Promise<boolean>;
  isFullscreen?: () => Promise<boolean>;
  isFocused?: () => Promise<boolean>;
  minimize?: () => Promise<void>;
  toggleMaximize?: () => Promise<void>;
  close?: () => Promise<void>;
  show?: () => Promise<void>;
  startDragging?: () => Promise<void>;
  onResized?: (cb: () => void) => Promise<() => void>;
  onFocusChanged?: (cb: (event: { payload: boolean }) => void) => Promise<() => void>;
};

let cachedEmbedMode: EmbedMode | null = null;
let desktopWindowBridgeBound = false;
let desktopWindowBridgeCleanup: (() => void) | null = null;

export function getTauriCurrentWindow(): TauriCurrentWindow | null {
  if (typeof window === "undefined") return null;
  const tauri = (window as unknown as {
    __TAURI__?: { window?: { getCurrentWindow?: () => TauriCurrentWindow } };
  }).__TAURI__;
  try {
    return tauri?.window?.getCurrentWindow?.() ?? null;
  } catch {
    return null;
  }
}

export function detectDesktopPlatform(): DesktopPlatform {
  if (typeof navigator === "undefined") return "other";
  const ua = `${navigator.userAgent || ""} ${navigator.platform || ""}`.toLowerCase();
  // Check macOS before Windows: "darwin" contains "win".
  if (ua.includes("mac") || ua.includes("darwin")) return "macos";
  if (ua.includes("win")) return "windows";
  return "other";
}

export function resolveDesktopPlatform(): DesktopPlatform {
  if (typeof document !== "undefined" && document.documentElement) {
    const fromRoot = document.documentElement.dataset.desktopPlatform;
    if (fromRoot === "macos" || fromRoot === "windows" || fromRoot === "other") {
      return fromRoot;
    }
  }
  return detectDesktopPlatform();
}

function syncWindowsBuildAttribute(): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  const root = document.documentElement;
  root.dataset.windowsBuild = "win11";
  const nav = typeof navigator !== "undefined"
    ? (navigator as Navigator & {
      userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<{ platformVersion?: string }> };
    })
    : null;
  if (!nav?.userAgentData?.getHighEntropyValues) return;
  void nav.userAgentData
    .getHighEntropyValues(["platformVersion"])
    .then((info) => {
      const major = Number.parseInt(String(info.platformVersion || "").split(".")[0] || "", 10);
      if (Number.isFinite(major)) {
        // Chromium / WebView2 reports platformVersion major >= 13 for Windows 11, 1..12 for Windows 10.
        root.dataset.windowsBuild = major >= 13 ? "win11" : "win10";
      }
    })
    .catch(() => {
      // Keep default win11 fallback
    });
}

function nudgeWebviewRepaint(root: HTMLElement): void {
  const schedule = typeof requestAnimationFrame === "function"
    ? requestAnimationFrame
    : (cb: FrameRequestCallback) => window.setTimeout(() => cb(0), 0);
  schedule(() => {
    root.dataset.repaintTick = root.dataset.repaintTick === "1" ? "0" : "1";
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("zymail:window-focus-repaint"));
    }
  });
}

function bindDesktopWindowBridge(platform: DesktopPlatform): void {
  if (desktopWindowBridgeBound || typeof document === "undefined" || !document.documentElement) {
    return;
  }
  const win = getTauriCurrentWindow();
  if (!win) return;
  desktopWindowBridgeBound = true;
  const root = document.documentElement;
  root.dataset.windowFocused = "true";

  const syncGeometryFlags = () => {
    if (win.isMaximized) {
      void win.isMaximized().then((maximized) => {
        root.dataset.windowMaximized = maximized ? "true" : "false";
        window.dispatchEvent(new CustomEvent("zymail:window-maximized", { detail: maximized }));
      }).catch(() => {});
    }
    if (win.isFullscreen) {
      void win.isFullscreen().then((fullscreen) => {
        root.dataset.windowFullscreen = fullscreen ? "true" : "false";
      }).catch(() => {});
    }
  };

  syncGeometryFlags();
  if (win.isFocused) {
    void win.isFocused().then((focused) => {
      root.dataset.windowFocused = focused ? "true" : "false";
    }).catch(() => {});
  }
  if (win.onResized) {
    void win.onResized(() => {
      syncGeometryFlags();
    }).catch(() => {});
  }
  if (win.onFocusChanged) {
    void win.onFocusChanged((event) => {
      const focused = Boolean(event?.payload);
      root.dataset.windowFocused = focused ? "true" : "false";
      if (focused && platform === "macos") {
        nudgeWebviewRepaint(root);
      }
    }).catch(() => {});
  }

  // Fallback window focus/blur and visibilitychange hooks keep unfocused dimming
  // accurate and nudge WKWebView to flush its CoreAnimation layer after occlusion.
  const handleWindowFocus = () => {
    root.dataset.windowFocused = "true";
    if (platform === "macos") nudgeWebviewRepaint(root);
  };
  const handleWindowBlur = () => {
    root.dataset.windowFocused = "false";
  };
  const handleVisibilityChange = () => {
    if (platform === "macos" && document.visibilityState === "visible") {
      nudgeWebviewRepaint(root);
    }
  };
  window.addEventListener("focus", handleWindowFocus);
  window.addEventListener("blur", handleWindowBlur);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  desktopWindowBridgeCleanup = () => {
    window.removeEventListener("focus", handleWindowFocus);
    window.removeEventListener("blur", handleWindowBlur);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  };

  // On Windows, window starts hidden (visible: false) to eliminate first-frame white flash.
  if (platform === "windows" && win.show && typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      void win.show?.().catch(() => {});
    });
  }
}

export function parseEmbedMode(search?: string): EmbedMode {
  const rawSearch = search !== undefined
    ? search
    : (typeof window !== "undefined" && window.location ? window.location.search : "");
  try {
    const params = new URLSearchParams(rawSearch || "");
    if (params.get("embed") === "desktop") return "desktop";
  } catch {
    // ignore malformed query strings
  }
  return "web";
}

export function getEmbedMode(): EmbedMode {
  if (cachedEmbedMode === null) {
    cachedEmbedMode = parseEmbedMode();
  }
  return cachedEmbedMode;
}

export function resetEmbedModeCacheForTests(): void {
  cachedEmbedMode = null;
  desktopWindowBridgeBound = false;
  if (desktopWindowBridgeCleanup) {
    desktopWindowBridgeCleanup();
    desktopWindowBridgeCleanup = null;
  }
}

export function initEmbedMode(): EmbedMode {
  const mode = parseEmbedMode();
  cachedEmbedMode = mode;
  if (typeof document !== "undefined" && document.documentElement) {
    const root = document.documentElement;
    root.dataset.embed = mode;
    if (mode === "desktop") {
      const platform = detectDesktopPlatform();
      root.dataset.desktopPlatform = platform;
      if (platform === "windows") {
        syncWindowsBuildAttribute();
      } else {
        delete root.dataset.windowsBuild;
      }
      if (platform === "macos") {
        root.dataset.vibrancy = "true";
      } else {
        delete root.dataset.vibrancy;
      }
      bindDesktopWindowBridge(platform);
    } else {
      delete root.dataset.desktopPlatform;
      delete root.dataset.windowsBuild;
      delete root.dataset.vibrancy;
      delete root.dataset.windowMaximized;
      delete root.dataset.windowFullscreen;
      delete root.dataset.windowFocused;
    }
  }
  return mode;
}

export function sidebarPreferenceKey(mode: EmbedMode): string {
  return `coremail_sidebar_collapsed_${mode}`;
}

export function readSidebarPreference(mode: EmbedMode): boolean | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(sidebarPreferenceKey(mode));
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // ignore storage errors
  }
  return null;
}

export function writeSidebarPreference(mode: EmbedMode, collapsed: boolean): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(sidebarPreferenceKey(mode), collapsed ? "true" : "false");
    }
  } catch {
    // ignore storage errors
  }
}

export function clearSidebarPreference(mode: EmbedMode): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(sidebarPreferenceKey(mode));
    }
  } catch {
    // ignore storage errors
  }
}
