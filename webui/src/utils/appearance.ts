export type AppearanceMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const APPEARANCE_STORAGE_KEY = "zymail_appearance_mode";
export const APPEARANCE_CHANGE_EVENT = "zymail:appearance-changed";

const LIGHT_THEME_COLOR = "#f8fafc";
const DARK_THEME_COLOR = "#151517";

export function normalizeAppearanceMode(raw: unknown): AppearanceMode {
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  return "system";
}

export function readStoredAppearanceMode(): AppearanceMode {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "system";
    const stored = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
    return normalizeAppearanceMode(stored);
  } catch {
    return "system";
  }
}

export function getSystemTheme(): ResolvedTheme {
  try {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return "light";
    }
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function resolveEffectiveTheme(
  mode: AppearanceMode,
  systemTheme: ResolvedTheme = getSystemTheme(),
): ResolvedTheme {
  if (mode === "light" || mode === "dark") return mode;
  return systemTheme;
}

export function getResolvedAppearanceTheme(): ResolvedTheme {
  if (typeof document !== "undefined") {
    const resolved = document.documentElement.dataset.resolvedTheme;
    if (resolved === "light" || resolved === "dark") return resolved;
    const pinned = document.documentElement.dataset.theme;
    if (pinned === "light" || pinned === "dark") return pinned;
  }
  return resolveEffectiveTheme(readStoredAppearanceMode());
}

function setMetaContent(name: string, content: string): void {
  if (typeof document === "undefined") return;
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (meta) meta.setAttribute("content", content);
}

export function applyAppearanceMode(
  mode: AppearanceMode,
  options?: { persistLocal?: boolean },
): ResolvedTheme {
  const normalized = normalizeAppearanceMode(mode);
  const resolved = resolveEffectiveTheme(normalized);

  if (options?.persistLocal !== false) {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        if (normalized === "system") {
          window.localStorage.removeItem(APPEARANCE_STORAGE_KEY);
        } else {
          window.localStorage.setItem(APPEARANCE_STORAGE_KEY, normalized);
        }
      }
    } catch {
      // Ignore storage quota/access errors; still apply theme to the DOM.
    }
  }

  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (normalized === "system") {
      root.removeAttribute("data-theme");
      setMetaContent("color-scheme", "light dark");
    } else {
      root.dataset.theme = normalized;
      setMetaContent("color-scheme", normalized);
    }
    root.dataset.resolvedTheme = resolved;
    setMetaContent("theme-color", resolved === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR);
  }

  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(
      new CustomEvent(APPEARANCE_CHANGE_EVENT, {
        detail: { mode: normalized, resolved },
      }),
    );
  }

  return resolved;
}

export function initAppearanceMode(): ResolvedTheme {
  return applyAppearanceMode(readStoredAppearanceMode(), { persistLocal: false });
}

export function subscribeAppearanceChanges(
  listener: (info: {
    mode: AppearanceMode;
    resolved: ResolvedTheme;
    systemTheme: ResolvedTheme;
  }) => void,
): () => void {
  if (typeof window === "undefined") return () => {};

  const emit = () => {
    const mode = readStoredAppearanceMode();
    const systemTheme = getSystemTheme();
    const resolved = resolveEffectiveTheme(mode, systemTheme);
    if (typeof document !== "undefined") {
      document.documentElement.dataset.resolvedTheme = resolved;
      setMetaContent("theme-color", resolved === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR);
    }
    listener({ mode, resolved, systemTheme });
  };

  let mediaQuery: MediaQueryList | null = null;
  try {
    if (typeof window.matchMedia === "function") {
      mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      mediaQuery.addEventListener?.("change", emit);
    }
  } catch {
    mediaQuery = null;
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key === APPEARANCE_STORAGE_KEY || event.key === null) {
      applyAppearanceMode(readStoredAppearanceMode(), { persistLocal: false });
    }
  };

  const handleAppearanceEvent = (event: Event) => {
    const detail = (event as CustomEvent<{ mode?: AppearanceMode; resolved?: ResolvedTheme }>).detail;
    const systemTheme = getSystemTheme();
    const mode = detail?.mode ? normalizeAppearanceMode(detail.mode) : readStoredAppearanceMode();
    const resolved = detail?.resolved === "dark" || detail?.resolved === "light"
      ? detail.resolved
      : resolveEffectiveTheme(mode, systemTheme);
    listener({ mode, resolved, systemTheme });
  };

  window.addEventListener("storage", handleStorage);
  window.addEventListener(APPEARANCE_CHANGE_EVENT, handleAppearanceEvent);

  return () => {
    mediaQuery?.removeEventListener?.("change", emit);
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener(APPEARANCE_CHANGE_EVENT, handleAppearanceEvent);
  };
}
