export type EmbedMode = "desktop" | "web";

let cachedEmbedMode: EmbedMode | null = null;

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
}

export function initEmbedMode(): EmbedMode {
  const mode = parseEmbedMode();
  cachedEmbedMode = mode;
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.dataset.embed = mode;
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
