import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPEARANCE_STORAGE_KEY,
  applyAppearanceMode,
  getResolvedAppearanceTheme,
  readStoredAppearanceMode,
  subscribeAppearanceChanges,
} from "./appearance";

function ensureMeta(name: string, content: string): HTMLMetaElement {
  let meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute("name", name);
    document.head.appendChild(meta);
  }
  meta.setAttribute("content", content);
  return meta;
}

describe("appearance utility", () => {
  let mediaListeners: Array<() => void> = [];
  let isDark = false;
  let originalStorageDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    mediaListeners = [];
    isDark = false;
    const store = new Map<string, string>();
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      writable: true,
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => { store.clear(); },
      },
    });
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-resolved-theme");
    ensureMeta("color-scheme", "light dark");
    ensureMeta("theme-color", "#f8fafc");
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("dark") ? isDark : false,
        media: query,
        addEventListener: (_type: string, cb: () => void) => {
          mediaListeners.push(cb);
        },
        removeEventListener: (_type: string, cb: () => void) => {
          mediaListeners = mediaListeners.filter((entry) => entry !== cb);
        },
      })),
    });
  });

  afterEach(() => {
    if (originalStorageDescriptor) {
      Object.defineProperty(window, "localStorage", originalStorageDescriptor);
    }
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-resolved-theme");
    vi.restoreAllMocks();
  });

  it("defaults to system mode and reflects dark/light overrides on DOM and meta tags", () => {
    expect(readStoredAppearanceMode()).toBe("system");
    expect(applyAppearanceMode("system")).toBe("light");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe("light dark");

    expect(applyAppearanceMode("dark")).toBe("dark");
    expect(readStoredAppearanceMode()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.resolvedTheme).toBe("dark");
    expect(getResolvedAppearanceTheme()).toBe("dark");
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe("dark");
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe("#151517");

    expect(applyAppearanceMode("system")).toBe("light");
    expect(window.localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("keeps a pinned override intact when OS matchMedia changes to match it", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeAppearanceChanges(listener);

    applyAppearanceMode("dark");
    isDark = true;
    mediaListeners.forEach((cb) => cb());

    expect(readStoredAppearanceMode()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    isDark = false;
    mediaListeners.forEach((cb) => cb());
    expect(readStoredAppearanceMode()).toBe("dark");
    expect(getResolvedAppearanceTheme()).toBe("dark");

    unsubscribe();
  });
});
