import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSidebarPreference,
  getEmbedMode,
  initEmbedMode,
  parseEmbedMode,
  readSidebarPreference,
  resetEmbedModeCacheForTests,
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
});
