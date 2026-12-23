import { hasTauriBridge, isTauriShellOrigin, type HostSurfaceKind } from "./hostSurface.ts";

export type NativeNotificationCategory =
  | "new_mail"
  | "sync_completed"
  | "auth_required"
  | "draft_approval_needed"
  | "update_available";

export interface NativeNotificationAction {
  schema_version: 1;
  scheme: "zy-mail";
  action: "open" | "mail" | "draft-approve" | "auth-login";
  targetId?: string;
  requestId?: string;
}

export interface NativeNotificationPayload {
  schema_version: 1;
  category: NativeNotificationCategory;
  title: string;
  subtitle?: string;
  body?: string;
  threadId?: string;
  silent?: boolean;
  action: NativeNotificationAction;
}

const VALID_CATEGORIES = new Set<NativeNotificationCategory>([
  "new_mail",
  "sync_completed",
  "auth_required",
  "draft_approval_needed",
  "update_available",
]);

const VALID_ACTIONS = new Set<NativeNotificationAction["action"]>([
  "open",
  "mail",
  "draft-approve",
  "auth-login",
]);

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,96}$/;

export function validateNotificationPayload(payload: NativeNotificationPayload): {
  ok: boolean;
  reason?: string;
} {
  if (!payload || payload.schema_version !== 1) return { ok: false, reason: "INVALID_SCHEMA_VERSION" };
  if (!VALID_CATEGORIES.has(payload.category)) return { ok: false, reason: "INVALID_CATEGORY" };
  if (typeof payload.title !== "string" || payload.title.trim().length === 0 || payload.title.length > 80) {
    return { ok: false, reason: "INVALID_TITLE" };
  }
  if (payload.subtitle !== undefined && payload.subtitle.length > 120) {
    return { ok: false, reason: "INVALID_SUBTITLE" };
  }
  if (payload.body !== undefined && payload.body.length > 240) {
    return { ok: false, reason: "INVALID_BODY" };
  }
  if (payload.threadId !== undefined && !SAFE_ID_RE.test(payload.threadId)) {
    return { ok: false, reason: "INVALID_THREAD_ID" };
  }

  const action = payload.action;
  if (!action || action.schema_version !== 1 || action.scheme !== "zy-mail" || !VALID_ACTIONS.has(action.action)) {
    return { ok: false, reason: "INVALID_ACTION" };
  }
  if ((action.action === "mail" || action.action === "draft-approve") && (!action.targetId || !SAFE_ID_RE.test(action.targetId))) {
    return { ok: false, reason: "MISSING_TARGET_ID" };
  }
  if (action.requestId !== undefined && !SAFE_REQUEST_ID_RE.test(action.requestId)) {
    return { ok: false, reason: "INVALID_REQUEST_ID" };
  }
  return { ok: true };
}

export function createMailNotificationPayload(input: {
  category: NativeNotificationCategory;
  title: string;
  sender?: string;
  summary?: string;
  threadId?: string;
  action: NativeNotificationAction;
  silent?: boolean;
}): NativeNotificationPayload {
  const subtitle = input.sender ? input.sender.trim().slice(0, 120) : undefined;
  const body = input.summary ? input.summary.trim().slice(0, 240) : undefined;
  return {
    schema_version: 1,
    category: input.category,
    title: input.title.trim().slice(0, 80) || "新邮件提醒",
    ...(subtitle ? { subtitle } : {}),
    ...(body ? { body } : {}),
    ...(input.threadId && SAFE_ID_RE.test(input.threadId) ? { threadId: input.threadId } : {}),
    silent: input.silent ?? input.category === "sync_completed",
    action: input.action,
  };
}

export function createDraftApprovalNotificationPayload(input: {
  draftId: string;
  subject?: string;
  recipientSummary?: string;
  requestId?: string;
}): NativeNotificationPayload {
  const cleanSubject = (input.subject ?? "").trim().slice(0, 120);
  const cleanRecipients = (input.recipientSummary ?? "").trim().slice(0, 200);
  return createMailNotificationPayload({
    category: "draft_approval_needed",
    title: "草稿待人工审阅批准",
    ...(cleanSubject ? { sender: cleanSubject } : {}),
    ...(cleanRecipients ? { summary: `收件人：${cleanRecipients}` } : {}),
    action: {
      schema_version: 1,
      scheme: "zy-mail",
      action: "draft-approve",
      targetId: input.draftId,
      ...(input.requestId ? { requestId: input.requestId } : {}),
    },
    silent: false,
  });
}

export function createAuthAlertNotificationPayload(input?: {
  reason?: string;
  requestId?: string;
}): NativeNotificationPayload {
  return createMailNotificationPayload({
    category: "auth_required",
    title: "邮箱会话已失效，请重新登录",
    ...(input?.reason ? { summary: input.reason.trim().slice(0, 200) } : {}),
    action: {
      schema_version: 1,
      scheme: "zy-mail",
      action: "auth-login",
      ...(input?.requestId ? { requestId: input.requestId } : {}),
    },
    silent: false,
  });
}

/** Decide whether a native banner should appear based on category and focus state. */
export function shouldShowNativeBanner(
  payload: Pick<NativeNotificationPayload, "category" | "silent">,
  { windowFocused = false } = {},
): boolean {
  if (payload.silent) return false;
  if (payload.category === "sync_completed") return false;
  if (windowFocused && payload.category === "new_mail") return false;
  return true;
}

/** Sliding-window deduplicator to avoid duplicate OS banners during polling/sync. */
export class NotificationDeduplicator {
  private readonly windowMs: number;
  private readonly seen = new Map<string, number>();

  constructor(windowMs = 15_000) {
    this.windowMs = Math.max(1_000, windowMs);
  }

  private keyOf(payload: NativeNotificationPayload): string {
    return [
      payload.category,
      payload.threadId ?? "",
      payload.action.action,
      payload.action.targetId ?? "",
      payload.title.trim(),
    ].join("|");
  }

  shouldEmit(payload: NativeNotificationPayload, nowMs = Date.now()): boolean {
    const key = this.keyOf(payload);
    const prev = this.seen.get(key);
    if (prev !== undefined && nowMs - prev < this.windowMs) {
      return false;
    }
    this.seen.set(key, nowMs);
    if (this.seen.size > 256) {
      for (const [entryKey, ts] of this.seen.entries()) {
        if (nowMs - ts >= this.windowMs) this.seen.delete(entryKey);
      }
    }
    return true;
  }
}

export function buildNotificationDeepLink(action: NativeNotificationAction): string {
  if (action.action === "mail" && action.targetId) {
    return `zy-mail://mail/${encodeURIComponent(action.targetId)}`;
  }
  if (action.action === "draft-approve" && action.targetId) {
    return `zy-mail://draft/${encodeURIComponent(action.targetId)}/approve`;
  }
  if (action.action === "auth-login") {
    return "zy-mail://auth/login";
  }
  return "zy-mail://open";
}

export interface DispatchNativeNotificationOptions {
  surface: HostSurfaceKind;
  notificationsEnabled: boolean;
  payload: NativeNotificationPayload;
  windowFocused?: boolean;
  deduplicator?: NotificationDeduplicator;
  nowMs?: number;
  sendPermissionGranted?: () => Promise<boolean>;
  requestPermission?: () => Promise<string>;
  sendNotification?: (opts: {
    title: string;
    body?: string;
    silent?: boolean;
    threadId?: string;
  }) => void;
  navigateDeepLink?: (url: string) => void;
}

export interface DispatchNativeNotificationResult {
  delivered:
    | "native"
    | "skipped_disabled"
    | "skipped_surface"
    | "skipped_permission"
    | "invalid_payload"
    | "deduplicated"
    | "suppressed_foreground";
  deepLink: string;
  reason?: string;
}

export type NativeNotificationPermissionState = "granted" | "denied" | "prompt" | "unsupported";

function permissionStateFromNotificationApi(
  permission: NotificationPermission | undefined,
): NativeNotificationPermissionState | null {
  if (permission === "granted") return "granted";
  if (permission === "denied") return "denied";
  if (permission === "default") return "prompt";
  return null;
}

/**
 * Read the current permission state without asking the user. Tauri's plugin
 * cannot distinguish an undecided state from a denied one, so a native false
 * is reported as `prompt` unless the Web Notification API exposes `denied`.
 */
export async function getNativeNotificationPermissionState(options?: {
  isGranted?: () => Promise<boolean>;
}): Promise<NativeNotificationPermissionState> {
  if (options?.isGranted) return (await options.isGranted()) ? "granted" : "prompt";
  if (typeof window !== "undefined") {
    const tauriNotif = (window as unknown as {
      __TAURI__?: {
        notification?: {
          isPermissionGranted?: () => Promise<boolean>;
        };
      };
    }).__TAURI__?.notification;
    if (tauriNotif?.isPermissionGranted) {
      if (await tauriNotif.isPermissionGranted()) return "granted";
      if (typeof Notification !== "undefined") {
        const state = permissionStateFromNotificationApi(Notification.permission);
        if (state) return state;
      }
      return "prompt";
    }
    if (typeof Notification !== "undefined") {
      return permissionStateFromNotificationApi(Notification.permission) ?? "prompt";
    }
  }
  return "unsupported";
}

/**
 * Request OS notification permission on standalone-desktop. The caller decides
 * when the user-facing prompt is appropriate; merely opening settings must use
 * `getNativeNotificationPermissionState` instead.
 */
export async function requestNativeNotificationPermission(options?: {
  isGranted?: () => Promise<boolean>;
  request?: () => Promise<string>;
}): Promise<NativeNotificationPermissionState> {
  if (options?.isGranted) {
    if (await options.isGranted()) return "granted";
    if (options.request) {
      const state = await options.request();
      return state === "granted" ? "granted" : "denied";
    }
    return "prompt";
  }
  if (typeof window !== "undefined") {
    const tauriNotif = (window as unknown as {
      __TAURI__?: {
        notification?: {
          isPermissionGranted?: () => Promise<boolean>;
          requestPermission?: () => Promise<string>;
        };
      };
    }).__TAURI__?.notification;
    if (tauriNotif?.isPermissionGranted) {
      if (await tauriNotif.isPermissionGranted()) return "granted";
      if (tauriNotif.requestPermission) {
        const res = await tauriNotif.requestPermission();
        return res === "granted" ? "granted" : "denied";
      }
      return "prompt";
    }
    if (typeof Notification !== "undefined") {
      if (Notification.permission === "granted") return "granted";
      if (Notification.permission === "denied") return "denied";
      const asked = await Notification.requestPermission();
      return asked === "granted" ? "granted" : "denied";
    }
  }
  return "unsupported";
}

/**
 * Sync unread/action badge count on the native app shell when supported.
 */
export async function setAppBadgeCount(
  surface: HostSurfaceKind,
  count: number,
  setBadge?: (value: number | null) => Promise<void> | void,
): Promise<boolean> {
  if (surface !== "standalone-desktop") return false;
  const normalized = Number.isFinite(count) && count > 0 ? Math.min(9999, Math.floor(count)) : null;
  if (setBadge) {
    await setBadge(normalized);
    return true;
  }
  if (typeof navigator !== "undefined" && "setAppBadge" in navigator) {
    const nav = navigator as Navigator & {
      setAppBadge?: (n?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    if (normalized === null && nav.clearAppBadge) {
      await nav.clearAppBadge();
      return true;
    }
    if (normalized !== null && nav.setAppBadge) {
      await nav.setAppBadge(normalized);
      return true;
    }
  }
  return false;
}

/**
 * Dispatch a bounded OS notification on standalone-desktop when enabled.
 * Suppresses full-body leakage and routes clicks strictly through zy-mail://.
 */
export async function dispatchNativeNotification(
  options: DispatchNativeNotificationOptions,
): Promise<DispatchNativeNotificationResult> {
  const deepLink = buildNotificationDeepLink(options.payload.action);
  const validation = validateNotificationPayload(options.payload);
  if (!validation.ok) {
    return { delivered: "invalid_payload", deepLink, reason: validation.reason };
  }

  if (options.surface !== "standalone-desktop") {
    return { delivered: "skipped_surface", deepLink };
  }
  if (!options.notificationsEnabled) {
    return { delivered: "skipped_disabled", deepLink };
  }
  if (!shouldShowNativeBanner(options.payload, { windowFocused: options.windowFocused })) {
    return { delivered: "suppressed_foreground", deepLink };
  }
  if (options.deduplicator && !options.deduplicator.shouldEmit(options.payload, options.nowMs)) {
    return { delivered: "deduplicated", deepLink };
  }

  const hasBridge = isTauriShellOrigin() && hasTauriBridge();
  const checkPermission = options.sendPermissionGranted
    ?? (async () => {
      if (!hasBridge) return false;
      const perm = (window as unknown as {
        __TAURI__?: {
          notification?: {
            isPermissionGranted?: () => Promise<boolean>;
          };
        };
      }).__TAURI__?.notification?.isPermissionGranted;
      return typeof perm === "function" ? await perm() : false;
    });

  let granted = await checkPermission();
  if (!granted && options.requestPermission) {
    const state = await options.requestPermission();
    granted = state === "granted";
  }
  if (!granted) {
    return { delivered: "skipped_permission", deepLink };
  }

  const emit = options.sendNotification
    ?? ((notif) => {
      const send = (window as unknown as {
        __TAURI__?: {
          notification?: {
            sendNotification?: (input: typeof notif) => void;
          };
        };
      }).__TAURI__?.notification?.sendNotification;
      if (typeof send === "function") send(notif);
    });

  emit({
    title: options.payload.title.slice(0, 80),
    ...(options.payload.body ? { body: options.payload.body.slice(0, 240) } : {}),
    ...(options.payload.silent !== undefined ? { silent: options.payload.silent } : {}),
    ...(options.payload.threadId ? { threadId: options.payload.threadId } : {}),
  });

  if (options.navigateDeepLink) {
    options.navigateDeepLink(deepLink);
  }

  return { delivered: "native", deepLink };
}
