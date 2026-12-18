export type EmbedMode = "dsh" | "desktop" | "web";

export type DshMailSyncPayload = {
  protocol: "dsh-mail/v1";
  type: "sync";
  theme?: "light" | "dark";
  locale?: string;
  topClearancePx?: number;
  hostSidebarCollapsed?: boolean;
  capabilities?: {
    agentHandoff?: boolean;
  };
};

export type NormalizedDshSync = {
  theme: "light" | "dark" | null;
  locale: string | null;
  topClearancePx: number;
  hostSidebarCollapsed: boolean;
  agentHandoff: boolean;
};

export const DSH_PROTOCOL = "dsh-mail/v1";
export const DSH_APP_PREFIX = "/api/dsh-mail/app";

let cachedEmbedMode: EmbedMode | null = null;
let dshChatBridgeReady = false;
const bridgeReadyListeners = new Set<() => void>();

export function parseEmbedMode(search?: string): EmbedMode {
  const rawSearch = search !== undefined
    ? search
    : (typeof window !== "undefined" && window.location ? window.location.search : "");
  try {
    const params = new URLSearchParams(rawSearch || "");
    const value = params.get("embed");
    if (value === "dsh") return "dsh";
    if (value === "desktop") return "desktop";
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
  dshChatBridgeReady = false;
  bridgeReadyListeners.clear();
}

export function initEmbedMode(): EmbedMode {
  const mode = parseEmbedMode();
  cachedEmbedMode = mode;
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.dataset.embed = mode;
  }
  return mode;
}

export function getApiBasePrefix(): string {
  if (typeof window === "undefined" || !window.location) return "";
  const pathname = window.location.pathname || "/";
  if (pathname === DSH_APP_PREFIX || pathname.startsWith(`${DSH_APP_PREFIX}/`)) {
    return DSH_APP_PREFIX;
  }
  return "";
}

export function resolveAppPath(path: string): string {
  const prefix = getApiBasePrefix();
  if (!prefix || !path.startsWith("/")) return path;
  if (path === prefix || path.startsWith(`${prefix}/`)) return path;
  if (path === "/") return `${prefix}/`;
  return `${prefix}${path}`;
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

export function isDshChatBridgeReady(): boolean {
  return dshChatBridgeReady;
}

export function subscribeDshChatBridgeReady(listener: () => void): () => void {
  bridgeReadyListeners.add(listener);
  return () => {
    bridgeReadyListeners.delete(listener);
  };
}

export function setDshChatBridgeReadyForTests(ready: boolean): void {
  if (dshChatBridgeReady !== ready) {
    dshChatBridgeReady = ready;
    for (const listener of bridgeReadyListeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  }
}

function setBridgeReady(next: boolean): void {
  if (dshChatBridgeReady === next) return;
  dshChatBridgeReady = next;
  for (const listener of bridgeReadyListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
}

export function normalizeDshSyncPayload(raw: unknown): NormalizedDshSync | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  if (data.protocol !== DSH_PROTOCOL || data.type !== "sync") return null;

  const topClearancePx =
    typeof data.topClearancePx === "number" &&
    Number.isInteger(data.topClearancePx) &&
    data.topClearancePx >= 0 &&
    data.topClearancePx <= 120
      ? data.topClearancePx
      : 0;

  const hostSidebarCollapsed = typeof data.hostSidebarCollapsed === "boolean"
    ? data.hostSidebarCollapsed
    : false;

  const capabilities =
    data.capabilities && typeof data.capabilities === "object" && !Array.isArray(data.capabilities)
      ? (data.capabilities as Record<string, unknown>)
      : null;

  const agentHandoff = capabilities?.agentHandoff === true;
  const theme = data.theme === "light" || data.theme === "dark" ? data.theme : null;
  const locale = typeof data.locale === "string" && data.locale.trim() ? data.locale.trim() : null;

  return {
    theme,
    locale,
    topClearancePx,
    hostSidebarCollapsed,
    agentHandoff,
  };
}

export function installDshSyncListener({
  onSync,
}: {
  onSync?: (payload: NormalizedDshSync) => void;
} = {}): () => void {
  if (typeof window === "undefined") return () => {};
  const mode = getEmbedMode();
  if (mode !== "dsh" || window.self === window.top) {
    setBridgeReady(false);
    return () => {};
  }

  const handler = (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return;
    if (event.source !== window.parent) return;
    const normalized = normalizeDshSyncPayload(event.data);
    if (!normalized) return;

    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.style.setProperty(
        "--embed-top-clearance",
        `${normalized.topClearancePx}px`,
      );
      if (normalized.theme) {
        document.documentElement.dataset.theme = normalized.theme;
      }
    }
    setBridgeReady(normalized.agentHandoff);
    onSync?.(normalized);
  };

  window.addEventListener("message", handler);
  return () => {
    window.removeEventListener("message", handler);
    setBridgeReady(false);
  };
}

export function postToDshParent(message: Record<string, unknown>): boolean {
  if (typeof window === "undefined") return false;
  if (getEmbedMode() !== "dsh" || window.self === window.top || !window.parent) {
    return false;
  }
  try {
    window.parent.postMessage(
      { protocol: DSH_PROTOCOL, ...message },
      window.location.origin,
    );
    return true;
  } catch {
    return false;
  }
}
