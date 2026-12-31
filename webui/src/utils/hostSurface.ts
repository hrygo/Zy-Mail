import { useEffect, useState } from "react";
import type { AppearanceMode } from "./appearance";

export type HostSurfaceKind = "standalone-desktop" | "browser-cli";

export interface DesktopCapabilities {
  tray: boolean;
  autostart: boolean;
  nativeNotifications: boolean;
  diagnosticExport: boolean;
}

export interface RuntimeSurfaceInfo {
  surface: HostSurfaceKind;
  holder: string | null;
  desktopCapabilities: DesktopCapabilities;
  playwrightDisabled?: boolean;
}

const DEFAULT_NO_CAPABILITIES: DesktopCapabilities = {
  tray: false,
  autostart: false,
  nativeNotifications: false,
  diagnosticExport: false,
};

const VALID_SURFACES = new Set<HostSurfaceKind>(["standalone-desktop", "browser-cli"]);

let cachedSurface: RuntimeSurfaceInfo | null = null;
let inflightSurface: Promise<RuntimeSurfaceInfo> | null = null;

const TAURI_SHELL_HOSTS = new Set(["tauri.localhost"]);

/**
 * True when the page is served from a Tauri WebView origin: `tauri://localhost` on
 * macOS/Linux, or `http(s)://tauri.localhost` on Windows (Tauri 2). The IPC bridge is
 * checked separately because a failed script injection must not disguise the origin.
 */
export function isTauriShellOrigin(
  location: Pick<Location, "protocol" | "hostname"> | null | undefined =
    typeof window !== "undefined" ? window.location : null,
): boolean {
  if (!location) return false;
  if (location.protocol === "tauri:") return true;
  return (location.protocol === "http:" || location.protocol === "https:")
    && TAURI_SHELL_HOSTS.has(location.hostname);
}

/** True only when both a Tauri WebView origin and the Tauri IPC bridge are present. */
export function isTauriBootstrapOrigin(
  location?: Pick<Location, "protocol" | "hostname"> | null,
): boolean {
  return isTauriShellOrigin(location) && hasTauriBridge();
}

export function hasTauriBridge(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: unknown };
    __TAURI__?: { core?: { invoke?: unknown } };
  };
  return (
    typeof w.__TAURI__?.core?.invoke === "function"
    || typeof w.__TAURI_INTERNALS__?.invoke === "function"
  );
}

export function fallbackRuntimeSurface(): RuntimeSurfaceInfo {
  if (hasTauriBridge()) {
    return {
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: {
        tray: true,
        autostart: true,
        nativeNotifications: true,
        diagnosticExport: true,
      },
      playwrightDisabled: true,
    };
  }
  return {
    surface: "browser-cli",
    holder: null,
    desktopCapabilities: { ...DEFAULT_NO_CAPABILITIES },
  };
}

export function normalizeRuntimeSurface(raw: unknown): RuntimeSurfaceInfo {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fallbackRuntimeSurface();
  }
  const data = raw as Record<string, unknown>;
  const surface = typeof data.surface === "string" && VALID_SURFACES.has(data.surface as HostSurfaceKind)
    ? (data.surface as HostSurfaceKind)
    : fallbackRuntimeSurface().surface;
  const holder = typeof data.holder === "string" && data.holder.trim() ? data.holder.trim() : null;
  const caps = data.desktopCapabilities && typeof data.desktopCapabilities === "object" && !Array.isArray(data.desktopCapabilities)
    ? (data.desktopCapabilities as Record<string, unknown>)
    : null;
  const allowDesktop = surface === "standalone-desktop";
  return {
    surface,
    holder,
    desktopCapabilities: {
      tray: allowDesktop && caps?.tray === true,
      autostart: allowDesktop && caps?.autostart === true,
      nativeNotifications: allowDesktop && caps?.nativeNotifications === true,
      diagnosticExport: allowDesktop && caps?.diagnosticExport === true,
    },
    playwrightDisabled: data.playwrightDisabled === true,
  };
}

export function getCachedRuntimeSurface(): RuntimeSurfaceInfo | null {
  return cachedSurface;
}

export function resetRuntimeSurfaceCacheForTests(): void {
  cachedSurface = null;
  inflightSurface = null;
}

export async function loadRuntimeSurface({
  fetchImpl = globalThis.fetch,
  force = false,
}: {
  fetchImpl?: typeof fetch;
  force?: boolean;
} = {}): Promise<RuntimeSurfaceInfo> {
  if (!force && cachedSurface) return cachedSurface;
  if (!force && inflightSurface) return inflightSurface;

  const url = "/api/runtime/surface";

  const task = (async (): Promise<RuntimeSurfaceInfo> => {
    if (isTauriBootstrapOrigin()) {
      return fallbackRuntimeSurface();
    }
    try {
      if (typeof fetchImpl !== "function") {
        return fallbackRuntimeSurface();
      }
      const response = await fetchImpl(url, {
        cache: "no-store",
        headers: { "x-zymail-ui": "1" },
      });
      if (!response.ok) return fallbackRuntimeSurface();
      const payload = await response.json();
      return normalizeRuntimeSurface(payload);
    } catch {
      return fallbackRuntimeSurface();
    }
  })();

  inflightSurface = task;
  const resolved = await task;
  cachedSurface = resolved;
  if (inflightSurface === task) inflightSurface = null;
  return resolved;
}

export type DesktopPhase =
  | "initializing"
  | "needs_legacy_migration"
  | "legacy_takeover_failed"
  | "needs_login"
  | "starting_sidecar"
  | "ready"
  | "attached_to_existing"
  | "error";

export interface LegacyServiceDetection {
  kind: "macos_launch_agent" | "windows_scheduled_task";
  descriptor: string;
  active: boolean;
}

export interface LegacyTakeoverRowCounts {
  emails: number;
  attachments: number;
  pipelineCursors: number;
}

export interface LegacyTakeoverPreview {
  service: LegacyServiceDetection | null;
  dataRoot: string;
  schemaVersion: number;
  counts?: LegacyTakeoverRowCounts | null;
  legacyDataRoot?: string | null;
  anchor?: { path: string; storeId: string; appRoot: string; dataHome: string } | null;
  plaintextSessionPresent: boolean;
  requiresRelogin: boolean;
}

export interface DesktopRuntimeSnapshot {
  phase: DesktopPhase;
  dataDir: string;
  holder: string | null;
  webuiPort: number | null;
  webuiOrigin: string | null;
  canonicalAccountEmail: string | null;
  savedCoremailUrl?: string | null;
  keychainDegraded: boolean;
  keychainRotated: boolean;
  legacyService: LegacyServiceDetection | null;
  /** Read-only takeover preview produced before the user confirms. */
  legacyTakeover?: LegacyTakeoverPreview | null;
  lastError: string | null;
}

export interface CliIntegrationStatus {
  status: string;
  state: string;
  wrapperPath: string;
  inPath: boolean;
  pathIntegration: string;
  code?: string | null;
  detail?: string | null;
}

export interface SkillsIntegrationStatus {
  status: string;
  code?: string | null;
  hosts: string[];
  unchanged: string[];
  skippedHosts: string[];
  detail?: string | null;
}

export interface DshPluginIntegrationStatus {
  status: string;
  code?: string | null;
  profiles: string[];
  hostActivation: string;
  detail?: string | null;
}

export interface DesktopIntegrationStatus {
  schemaVersion: number;
  appVersion: string;
  status: "ready" | "attention" | "degraded" | string;
  checkedAtEpochSeconds: number;
  cli: CliIntegrationStatus;
  skills: SkillsIntegrationStatus;
  dshPlugin: DshPluginIntegrationStatus;
  hostActivation: string;
}

export interface DesktopPreferences {
  tray_enabled: boolean;
  autostart_enabled: boolean;
  notifications_enabled: boolean;
  auto_update_enabled?: boolean;
  onboarding_completed: boolean;
  badge_mode?: DesktopBadgeMode;
  notification_privacy_mode?: DesktopNotificationPrivacyMode;
  appearance_mode?: AppearanceMode;
  dnd_until_epoch_ms?: number | null;
  window_bounds?: DesktopWindowBounds | null;
}

export type DesktopUpdatePhase =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "staging"
  | "ready_to_restart"
  | "applying"
  | "unsupported"
  | "error";

export interface DesktopUpdateSnapshot {
  schemaVersion: number;
  phase: DesktopUpdatePhase;
  autoUpdateEnabled: boolean;
  currentVersion: string;
  targetVersion?: string | null;
  releaseUrl?: string | null;
  stagedAtMs?: number | null;
  lastCheckedAtMs?: number | null;
  downloadReceivedBytes: number;
  downloadTotalBytes?: number | null;
  unsupportedReason?: string | null;
  errorMessage?: string | null;
  readyToRestart: boolean;
}

export type DesktopBadgeMode = "priority_and_approvals" | "all_unread" | "off";

export type DesktopNotificationPrivacyMode = "summary" | "minimal";

export interface DesktopWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface DesktopBadgeCounts {
  unreadPriority: number;
  unreadTotal: number;
  awaitingApprovals: number;
}

export interface LegacyTakeoverResponse {
  outcome: unknown;
  runtime: DesktopRuntimeSnapshot;
}

export interface CompleteNativeLoginPayload {
  canonicalAccountEmail: string;
  expectedCoremailUrl: string;
  sid: string;
  cookieString: string;
  auth?: string | null;
  finalUrl: string;
}

export interface HarvestNativeLoginPayload {
  canonicalAccountEmail: string;
  expectedCoremailUrl: string;
  auth?: string | null;
}

export async function invokeDesktopCommand<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<T | null> {
  const effectiveSurface = surfaceOverride !== undefined ? surfaceOverride : cachedSurface;
  if (effectiveSurface?.surface !== "standalone-desktop") {
    return null;
  }
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: (cmd: string, payload?: Record<string, unknown>) => Promise<T> };
    __TAURI__?: { core?: { invoke?: (cmd: string, payload?: Record<string, unknown>) => Promise<T> } };
  };
  const invoker = w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke;
  if (typeof invoker !== "function") return null;
  return invoker(command, args);
}

export async function fetchDesktopRuntimeStatus(
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopRuntimeSnapshot | null> {
  return invokeDesktopCommand<DesktopRuntimeSnapshot>(
    "get_desktop_runtime_status",
    undefined,
    surfaceOverride,
  );
}

/** Read the App-owned CLI, Skills and DSH convergence receipt. */
export async function fetchDesktopIntegrationStatus(
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopIntegrationStatus | null> {
  return invokeDesktopCommand<DesktopIntegrationStatus | null>(
    "get_desktop_integration_status",
    undefined,
    surfaceOverride,
  ).then((value) => value ?? null);
}

/** Retry the same safe, idempotent convergence used when the App starts. */
export async function retryDesktopIntegration(
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopIntegrationStatus | null> {
  return invokeDesktopCommand<DesktopIntegrationStatus>(
    "retry_desktop_integration",
    undefined,
    surfaceOverride,
  );
}

/**
 * Ask the native shell to navigate the main WebView through the sidecar's
 * bootstrap entry. The ephemeral local API token stays in Rust and is
 * exchanged for an HttpOnly host-only cookie, so it never reaches page JS.
 */
export async function enterDesktopWebui(
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<boolean | null> {
  return invokeDesktopCommand<boolean>(
    "enter_desktop_webui",
    undefined,
    surfaceOverride,
  );
}

export async function confirmLegacyCliTakeover(
  confirm: boolean,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<LegacyTakeoverResponse | null> {
  return invokeDesktopCommand<LegacyTakeoverResponse>(
    "confirm_legacy_cli_takeover",
    { confirm },
    surfaceOverride,
  );
}

export async function fetchDesktopPreferences(
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopPreferences | null> {
  return invokeDesktopCommand<DesktopPreferences>(
    "get_desktop_preferences",
    undefined,
    surfaceOverride,
  );
}

export async function setDesktopBadgeMode(
  mode: DesktopBadgeMode,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopPreferences | null> {
  return invokeDesktopCommand<DesktopPreferences>(
    "set_badge_mode",
    { mode },
    surfaceOverride,
  );
}

export async function setDesktopNotificationPrivacyMode(
  mode: DesktopNotificationPrivacyMode,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopPreferences | null> {
  return invokeDesktopCommand<DesktopPreferences>(
    "set_notification_privacy_mode",
    { mode },
    surfaceOverride,
  );
}

export async function setDesktopAppearanceMode(
  mode: AppearanceMode,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopPreferences | null> {
  return invokeDesktopCommand<DesktopPreferences>(
    "set_appearance_mode",
    { mode },
    surfaceOverride,
  );
}

export async function setDesktopDndUntil(
  epochMs: number | null,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopPreferences | null> {
  return invokeDesktopCommand<DesktopPreferences>(
    "set_dnd_until",
    { epochMs },
    surfaceOverride,
  );
}

export async function syncDesktopBadge(
  counts: DesktopBadgeCounts,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<number | null> {
  return invokeDesktopCommand<number | null>(
    "sync_desktop_badge",
    {
      unreadPriority: counts.unreadPriority,
      unreadTotal: counts.unreadTotal,
      awaitingApprovals: counts.awaitingApprovals,
    },
    surfaceOverride,
  );
}

export async function dismissNativeNotifications(
  keys: string[],
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<number | null> {
  return invokeDesktopCommand<number>(
    "dismiss_native_notifications",
    { keys },
    surfaceOverride,
  );
}

export async function revealDownloadedFile(
  path: string,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<void | null> {
  return invokeDesktopCommand<void>(
    "reveal_downloaded_file",
    { path },
    surfaceOverride,
  );
}

export interface DroppedAttachmentPayload {
  name: string;
  mimeType: string;
  base64Data: string;
  localPath: string;
}

export interface DesktopFileDropEvent {
  token: string;
  files: Array<{ name: string; size: number }>;
}

export async function readDroppedAttachment(
  token: string,
  index: number,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DroppedAttachmentPayload | null> {
  return invokeDesktopCommand<DroppedAttachmentPayload>(
    "read_dropped_attachment",
    { token, index },
    surfaceOverride,
  );
}

export async function quickLookLocalFile(
  path: string,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<void | null> {
  return invokeDesktopCommand<void>(
    "quick_look_file",
    { path },
    surfaceOverride,
  );
}

export function subscribeDesktopFileDrag(
  handlers: {
    onDragState?: (state: "enter" | "leave" | "drop") => void;
    onDrop?: (event: DesktopFileDropEvent) => void;
  },
  surfaceOverride?: RuntimeSurfaceInfo | null,
): () => void {
  if (surfaceOverride && surfaceOverride.surface !== "standalone-desktop") {
    return () => {};
  }
  if (typeof window === "undefined") return () => {};
  const listen = (window as unknown as {
    __TAURI__?: {
      event?: {
        listen?: <T>(
          name: string,
          cb: (e: { payload?: T }) => void,
        ) => Promise<() => void>;
      };
    };
  }).__TAURI__?.event?.listen;
  if (typeof listen !== "function") return () => {};
  let disposed = false;
  const unlisteners: Array<() => void> = [];
  if (handlers.onDragState) {
    void listen<{ state?: "enter" | "leave" | "drop" }>("desktop-file-drag", (e) => {
      if (!disposed && e?.payload?.state) handlers.onDragState?.(e.payload.state);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisteners.push(fn);
      })
      .catch(() => {});
  }
  if (handlers.onDrop) {
    void listen<DesktopFileDropEvent>("desktop-file-drop", (e) => {
      if (!disposed && e?.payload?.token && Array.isArray(e.payload.files)) {
        handlers.onDrop?.(e.payload);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisteners.push(fn);
      })
      .catch(() => {});
  }
  return () => {
    disposed = true;
    for (const fn of unlisteners) fn();
  };
}

export async function updateDesktopPreference(
  kind: "tray" | "autostart" | "notifications" | "auto_update" | "onboarding",
  enabled: boolean,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopPreferences | null> {
  const command =
    kind === "tray"
      ? "set_tray_enabled"
      : kind === "autostart"
        ? "set_autostart_enabled"
        : kind === "auto_update"
          ? "set_auto_update_enabled"
          : kind === "onboarding"
            ? "set_onboarding_completed"
            : "set_notifications_enabled";
  return invokeDesktopCommand<DesktopPreferences>(command, { enabled }, surfaceOverride);
}

export async function fetchDesktopUpdateStatus(
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopUpdateSnapshot | null> {
  return invokeDesktopCommand<DesktopUpdateSnapshot>(
    "get_desktop_update_status",
    undefined,
    surfaceOverride,
  );
}

export async function checkDesktopUpdate(
  options?: { downloadNow?: boolean },
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopUpdateSnapshot | null> {
  return invokeDesktopCommand<DesktopUpdateSnapshot>(
    "check_desktop_update",
    options?.downloadNow ? { downloadNow: true } : undefined,
    surfaceOverride,
  );
}

export async function restartToApplyDesktopUpdate(
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<void | null> {
  return invokeDesktopCommand<void>(
    "restart_to_apply_desktop_update",
    undefined,
    surfaceOverride,
  );
}

export function subscribeDesktopUpdateState(
  onState: (snapshot: DesktopUpdateSnapshot) => void,
  surfaceOverride?: RuntimeSurfaceInfo | null,
  options?: { onReady?: () => void },
): () => void {
  if (surfaceOverride && surfaceOverride.surface !== "standalone-desktop") {
    options?.onReady?.();
    return () => {};
  }
  if (typeof window === "undefined") {
    options?.onReady?.();
    return () => {};
  }
  const listen = (window as unknown as {
    __TAURI__?: {
      event?: {
        listen?: <T>(
          name: string,
          cb: (e: { payload?: T }) => void,
        ) => Promise<() => void>;
      };
    };
  }).__TAURI__?.event?.listen;
  if (typeof listen !== "function") {
    options?.onReady?.();
    return () => {};
  }
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listen<DesktopUpdateSnapshot>("desktop-update-state", (event) => {
    if (!disposed && event?.payload && typeof event.payload.phase === "string") {
      onState(event.payload);
    }
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {})
    .finally(() => {
      options?.onReady?.();
    });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export async function exportDesktopDiagnostics(
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<string | null> {
  return invokeDesktopCommand<string>(
    "export_sanitized_diagnostics",
    undefined,
    surfaceOverride,
  );
}

export type AuthWindowStateEvt =
  | "opened"
  | "detected"
  | "awaiting_email"
  | "completed"
  | "closed"
  | "timeout"
  | "error";

/** Lifecycle payload emitted by the native shell; credentials never ride in it. */
export interface AuthWindowStateEvent {
  state: AuthWindowStateEvt;
  message?: string | null;
  snapshot?: DesktopRuntimeSnapshot | null;
}

export type TrayCommandAction =
  | "sync_inbox"
  | "sync_outbound"
  | "print_current"
  | "new_compose"
  | "open_settings"
  | "open_update"
  | "restart_to_update"
  | "open_plan_today"
  | "open_daily_report"
  | "open_onboarding"
  | "open_hotkeys"
  | "toggle_sidebar"
  | "toggle_split"
  | "focus_search"
  | "mail_reply"
  | "mail_reply_all"
  | "mail_forward"
  | "mail_mark_handled"
  | "mail_snooze"
  | "navigate:today"
  | "navigate:inbox"
  | "navigate:outbound"
  | "navigate:drafts"
  | "navigate:actions"
  | "navigate:knowledge"
  | "navigate:spam";

export interface TrayCommandEvent {
  schemaVersion: number;
  action: TrayCommandAction;
}

export interface DownloadFinishedEvent {
  schemaVersion: number;
  success: boolean;
  path?: string;
  fileName?: string;
}

export interface PublicProfileOnboardingResult {
  status: "created" | "existing";
  profilePath: string;
  webmailUrl: string;
  coremailApiBase: string;
  profileId: string;
}

/**
 * Persist the public-default first-install product profile (policies/product-
 * profile.json) from the native welcome form. The Rust command validates the
 * URL/email, never overwrites an existing valid profile, and writes atomically.
 */
export async function savePublicProductProfile(
  webmailUrl: string,
  email: string,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<PublicProfileOnboardingResult | null> {
  return invokeDesktopCommand<PublicProfileOnboardingResult>(
    "save_public_product_profile",
    { webmailUrl: webmailUrl.trim(), email: email.trim() },
    surfaceOverride,
  );
}

export async function openCoremailLoginWebview(
  coremailUrl: string,
  surfaceOverride?: RuntimeSurfaceInfo | null,
  accountEmail?: string | null,
): Promise<void | null> {
  const args: Record<string, unknown> = { coremailUrl };
  if (accountEmail && accountEmail.trim()) {
    args.accountEmail = accountEmail.trim();
  }
  return invokeDesktopCommand<void>(
    "open_coremail_login_webview",
    args,
    surfaceOverride,
  );
}

/**
 * Subscribe to native auth-window lifecycle events. The Tauri event API is read
 * lazily from `window.__TAURI__` so unit tests and non-Tauri surfaces stay inert.
 */
export function subscribeAuthWindowState(
  handler: (event: AuthWindowStateEvent) => void,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): () => void {
  if (surfaceOverride && surfaceOverride.surface !== "standalone-desktop") {
    return () => {};
  }
  if (typeof window === "undefined") return () => {};
  const listen = (window as unknown as {
    __TAURI__?: {
      event?: {
        listen?: (
          name: string,
          cb: (e: { payload?: AuthWindowStateEvent }) => void,
        ) => Promise<() => void>;
      };
    };
  }).__TAURI__?.event?.listen;
  if (typeof listen !== "function") return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listen("zymail://auth-window-state", (e) => {
    if (!disposed && e?.payload) handler(e.payload);
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    if (unlisten) unlisten();
  };
}

/**
 * Subscribe to bounded commands selected from the native tray. The tray never
 * sends mail content, credentials or approval grants; the WebUI applies its
 * normal in-page action guards after receiving the event.
 */
export function subscribeTrayCommand(
  handler: (event: TrayCommandEvent) => void,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): () => void {
  if (surfaceOverride && surfaceOverride.surface !== "standalone-desktop") {
    return () => {};
  }
  if (typeof window === "undefined") return () => {};
  const listen = (window as unknown as {
    __TAURI__?: {
      event?: {
        listen?: (
          name: string,
          cb: (event: { payload?: TrayCommandEvent }) => void,
        ) => Promise<() => void>;
      };
    };
  }).__TAURI__?.event?.listen;
  if (typeof listen !== "function") return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listen("zymail://tray-command", (event) => {
    if (disposed || event?.payload?.schemaVersion !== 1) return;
    handler(event.payload);
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    if (unlisten) unlisten();
  };
}

/**
 * Subscribe to bounded native download completion events. The event only
 * carries a local destination path and file name; mail content and credentials
 * never enter this channel.
 */
export function subscribeDownloadFinished(
  handler: (event: DownloadFinishedEvent) => void,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): () => void {
  if (surfaceOverride && surfaceOverride.surface !== "standalone-desktop") {
    return () => {};
  }
  if (typeof window === "undefined") return () => {};
  const listen = (window as unknown as {
    __TAURI__?: {
      event?: {
        listen?: (
          name: string,
          cb: (e: { payload?: DownloadFinishedEvent }) => void,
        ) => Promise<() => void>;
      };
    };
  }).__TAURI__?.event?.listen;
  if (typeof listen !== "function") return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listen("zymail://download-finished", (e) => {
    if (!disposed && e?.payload) handler(e.payload);
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    if (unlisten) unlisten();
  };
}

export async function completeNativeLogin(
  payload: CompleteNativeLoginPayload,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopRuntimeSnapshot | null> {
  return invokeDesktopCommand<DesktopRuntimeSnapshot>(
    "complete_native_login",
    { payload },
    surfaceOverride,
  );
}

export async function harvestNativeLoginFromAuthWindow(
  payload: HarvestNativeLoginPayload,
  surfaceOverride?: RuntimeSurfaceInfo | null,
): Promise<DesktopRuntimeSnapshot | null> {
  return invokeDesktopCommand<DesktopRuntimeSnapshot>(
    "harvest_native_login_from_auth_window",
    { payload },
    surfaceOverride,
  );
}

export function useRuntimeSurface(override?: RuntimeSurfaceInfo | null): {
  surfaceInfo: RuntimeSurfaceInfo | null;
  loading: boolean;
} {
  const [surfaceInfo, setSurfaceInfo] = useState<RuntimeSurfaceInfo | null>(() => (
    override !== undefined ? override : cachedSurface
  ));
  const [loading, setLoading] = useState<boolean>(() => (
    override !== undefined ? false : cachedSurface === null
  ));

  useEffect(() => {
    if (override !== undefined) {
      setSurfaceInfo(override);
      setLoading(false);
      return;
    }
    if (cachedSurface) {
      setSurfaceInfo(cachedSurface);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void loadRuntimeSurface().then((info) => {
      if (cancelled) return;
      setSurfaceInfo(info);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [override]);

  return { surfaceInfo, loading };
}
