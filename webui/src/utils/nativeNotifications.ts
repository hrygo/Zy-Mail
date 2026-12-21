import { hasTauriBridge, isTauriShellOrigin, type HostSurfaceKind } from "./hostSurface";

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
  delivered: "native" | "skipped_disabled" | "skipped_surface" | "skipped_permission";
  deepLink: string;
}

/**
 * Dispatch a bounded OS notification on standalone-desktop when enabled.
 * Suppresses full-body leakage and routes clicks strictly through zy-mail://.
 */
export async function dispatchNativeNotification(
  options: DispatchNativeNotificationOptions,
): Promise<DispatchNativeNotificationResult> {
  const deepLink = buildNotificationDeepLink(options.payload.action);

  if (options.surface !== "standalone-desktop") {
    return { delivered: "skipped_surface", deepLink };
  }
  if (!options.notificationsEnabled) {
    return { delivered: "skipped_disabled", deepLink };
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
