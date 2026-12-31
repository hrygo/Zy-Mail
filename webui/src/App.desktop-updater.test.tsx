import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { ONBOARDING_STORAGE_KEY } from "./components/OnboardingModal";
import { resetRuntimeSurfaceCacheForTests } from "./utils/hostSurface";

const state = vi.hoisted(() => ({
  guard: null as (() => Promise<boolean>) | null,
}));

vi.mock("./components/ComposeMailView", async () => {
  const { useEffect } = await import("react");
  return {
    ComposeMailView: ({ onNavigationGuardChange }: any) => {
      useEffect(() => {
        onNavigationGuardChange?.(() => state.guard?.() ?? Promise.resolve(true));
        return () => onNavigationGuardChange?.(null);
      }, [onNavigationGuardChange]);
      return <div data-testid="desktop-updater-compose">写邮件</div>;
    },
  };
});

vi.mock("./components/Header", () => ({
  Header: ({ leadingSlotRef, trailingSlotRef }: any) => (
    <header>
      <div ref={leadingSlotRef} />
      <div ref={trailingSlotRef} />
    </header>
  ),
}));

vi.mock("./components/SettingsPanel", () => ({
  SettingsPanel: ({ initialSection, desktopUpdateManaged, desktopUpdateState }: any) => (
    <div
      data-testid="desktop-updater-settings"
      data-section={initialSection}
      data-managed={String(Boolean(desktopUpdateManaged))}
      data-phase={desktopUpdateState?.phase ?? ""}
    />
  ),
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const storageDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetRuntimeSurfaceCacheForTests();
  const values = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      get length() { return values.size; },
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, String(value)),
      removeItem: (key: string) => values.delete(key),
      key: (index: number) => [...values.keys()][index] ?? null,
    },
  });
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  window.history.replaceState(null, "", "/?embed=desktop");
  state.guard = vi.fn().mockResolvedValue(true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  delete (window as unknown as Record<string, unknown>).__TAURI__;
  resetRuntimeSurfaceCacheForTests();
  if (storageDescriptor) Object.defineProperty(window, "localStorage", storageDescriptor);
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

test("desktop mode skips /api/update/status polling and lets live desktop-update-state override slow initial snapshot", async () => {
  const fetchUrls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    fetchUrls.push(String(url));
    if (url === "/api/runtime/surface") {
      return {
        ok: true,
        json: async () => ({
          surface: "standalone-desktop",
          holder: "coremail-standalone",
          desktopCapabilities: { tray: true, autostart: true, nativeNotifications: true, diagnosticExport: true },
        }),
      };
    }
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [], items: [], results: [], total: 0, pageCount: 1 }) };
  }));

  const listeners = new Map<string, (e: { payload?: unknown }) => void>();
  let resolveInitialStatus!: (snap: unknown) => void;
  const invokeMock = vi.fn((cmd: string) => {
    if (cmd === "get_desktop_preferences") {
      return Promise.reject(new Error("prefs failed"));
    }
    if (cmd === "get_desktop_update_status") {
      return new Promise((resolve) => {
        resolveInitialStatus = resolve;
      });
    }
    return Promise.resolve(null);
  });
  (window as unknown as Record<string, unknown>).__TAURI__ = {
    core: { invoke: invokeMock },
    event: {
      listen: vi.fn(async (name: string, cb: (e: { payload?: unknown }) => void) => {
        listeners.set(name, cb);
        return vi.fn();
      }),
    },
  };

  await act(async () => {
    root.render(<App initialView="compose" />);
  });
  await flushMicrotasks();

  expect(fetchUrls.filter((u) => u.includes("/api/update/status"))).toHaveLength(0);
  expect(listeners.has("desktop-update-state")).toBe(true);

  // A live event arrives before the slower stale initial status resolves.
  await act(async () => {
    listeners.get("desktop-update-state")?.({
      payload: {
        schemaVersion: 1,
        phase: "ready_to_restart",
        autoUpdateEnabled: true,
        currentVersion: "2.4.2",
        targetVersion: "2.5.0",
        downloadReceivedBytes: 0,
        readyToRestart: true,
      },
    });
  });
  await act(async () => {
    resolveInitialStatus({
      schemaVersion: 1,
      phase: "idle",
      autoUpdateEnabled: true,
      currentVersion: "2.4.2",
      downloadReceivedBytes: 0,
      readyToRestart: false,
    });
  });
  await flushMicrotasks();

  const pill = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-update-ready-pill"]');
  expect(pill?.textContent).toContain("v2.5.0 已就绪 · 重启升级");
});

test("dirty compose guard blocks tray restart_to_update and resets so a clean retry invokes native restart", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/runtime/surface") {
      return {
        ok: true,
        json: async () => ({
          surface: "standalone-desktop",
          holder: "coremail-standalone",
          desktopCapabilities: { tray: true, autostart: true, nativeNotifications: true, diagnosticExport: true },
        }),
      };
    }
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [], items: [], results: [], total: 0, pageCount: 1 }) };
  }));

  const listeners = new Map<string, (e: { payload?: unknown }) => void>();
  const invokeMock = vi.fn(async (cmd: string) => {
    if (cmd === "get_desktop_update_status") {
      return {
        schemaVersion: 1,
        phase: "ready_to_restart",
        autoUpdateEnabled: true,
        currentVersion: "2.4.2",
        targetVersion: "2.5.0",
        downloadReceivedBytes: 0,
        readyToRestart: true,
      };
    }
    if (cmd === "restart_to_apply_desktop_update") return undefined;
    return null;
  });
  (window as unknown as Record<string, unknown>).__TAURI__ = {
    core: { invoke: invokeMock },
    event: {
      listen: vi.fn(async (name: string, cb: (e: { payload?: unknown }) => void) => {
        listeners.set(name, cb);
        return vi.fn();
      }),
    },
  };

  state.guard = vi.fn().mockResolvedValue(false);
  await act(async () => {
    root.render(<App initialView="compose" />);
  });
  await flushMicrotasks();

  await act(async () => {
    listeners.get("zymail://tray-command")?.({ payload: { schemaVersion: 1, action: "restart_to_update" } });
  });
  await flushMicrotasks();
  expect(invokeMock).not.toHaveBeenCalledWith("restart_to_apply_desktop_update", undefined);
  expect(container.querySelector<HTMLButtonElement>('[data-testid="sidebar-update-ready-pill"]')?.disabled).toBe(false);

  state.guard = vi.fn().mockResolvedValue(true);
  await act(async () => {
    listeners.get("zymail://tray-command")?.({ payload: { schemaVersion: 1, action: "restart_to_update" } });
  });
  await flushMicrotasks();
  expect(invokeMock).toHaveBeenCalledWith("restart_to_apply_desktop_update", undefined);
});

test("missing Tauri bridge resets restarting state and error toast action closes toast and opens shortcuts settings", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/runtime/surface") {
      return {
        ok: true,
        json: async () => ({
          surface: "standalone-desktop",
          holder: "coremail-standalone",
          desktopCapabilities: { tray: true, autostart: true, nativeNotifications: true, diagnosticExport: true },
        }),
      };
    }
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [], items: [], results: [], total: 0, pageCount: 1 }) };
  }));

  const listeners = new Map<string, (e: { payload?: unknown }) => void>();
  const invokeMock = vi.fn(async (cmd: string) => {
    if (cmd === "get_desktop_update_status") {
      return {
        schemaVersion: 1,
        phase: "ready_to_restart",
        autoUpdateEnabled: true,
        currentVersion: "2.4.2",
        targetVersion: "2.5.0",
        downloadReceivedBytes: 0,
        readyToRestart: true,
      };
    }
    return null;
  });
  (window as unknown as Record<string, unknown>).__TAURI__ = {
    core: { invoke: invokeMock },
    event: {
      listen: vi.fn(async (name: string, cb: (e: { payload?: unknown }) => void) => {
        listeners.set(name, cb);
        return vi.fn();
      }),
    },
  };

  await act(async () => {
    root.render(<App initialView="compose" />);
  });
  await flushMicrotasks();

  // Simulate bridge vanishing before click.
  delete (window as unknown as Record<string, unknown>).__TAURI__;
  const pill = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-update-ready-pill"]')!;
  await act(async () => {
    pill.click();
  });
  await flushMicrotasks();

  expect(pill.disabled).toBe(false);
  const toastAction = container.querySelector<HTMLButtonElement>(".sync-toast__action-btn");
  expect(toastAction?.textContent).toBe("查看更新");
  await act(async () => {
    toastAction?.click();
  });
  await flushMicrotasks();

  expect(container.querySelector(".sync-toast")).toBeNull();
  const settings = container.querySelector('[data-testid="desktop-updater-settings"]');
  expect(settings?.getAttribute("data-section")).toBe("shortcuts");
  expect(settings?.getAttribute("data-managed")).toBe("true");
});
