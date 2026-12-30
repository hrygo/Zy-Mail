import { useEffect, useState } from "react";
import "../styles/onboarding.css";
import { BRAND_DISPLAY_NAME } from "../brand";
import {
  exportDesktopDiagnostics,
  fetchDesktopPreferences,
  setDesktopBadgeMode,
  setDesktopDndUntil,
  setDesktopNotificationPrivacyMode,
  updateDesktopPreference,
  type DesktopBadgeMode,
  type DesktopNotificationPrivacyMode,
  type RuntimeSurfaceInfo,
} from "../utils/hostSurface";
import {
  getNativeNotificationPermissionState,
  requestNativeNotificationPermission,
  type NativeNotificationPermissionState,
} from "../utils/nativeNotifications";

export type DesktopPreferencesMode =
  | "onboarding"
  | "settings-general"
  | "settings-notifications"
  | "settings-diagnostics";

export interface DesktopPreferencesSectionProps {
  mode: DesktopPreferencesMode;
  surfaceInfo: RuntimeSurfaceInfo | null;
  active?: boolean;
}

const NOTIFICATION_PERMISSION_COPY: Record<
  NativeNotificationPermissionState | "checking",
  string
> = {
  checking: "正在检查系统通知权限…",
  granted: "已授权，系统通知可正常送达",
  prompt: "尚未授权。点击右侧按钮后由系统确认",
  denied: "系统已拒绝通知权限。请在系统设置 → 通知中允许“小原 Mail”；未授权期间降级为应用内提示。",
  unsupported: "当前环境无法读取系统通知权限状态，将使用应用内轻提示；如需系统横幅请在系统设置 → 通知中开启。",
};

/** Compute end-of-day timestamp in Asia/Shanghai (UTC+8). */
export function computeEndOfTodayCstEpochMs(nowMs: number = Date.now()): number {
  const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
  const cstNow = new Date(nowMs + CST_OFFSET_MS);
  const cstEnd = Date.UTC(
    cstNow.getUTCFullYear(),
    cstNow.getUTCMonth(),
    cstNow.getUTCDate(),
    23,
    59,
    59,
    999,
  );
  return cstEnd - CST_OFFSET_MS;
}

export function DesktopPreferencesSection({
  mode,
  surfaceInfo,
  active = true,
}: DesktopPreferencesSectionProps) {
  const [trayEnabled, setTrayEnabled] = useState(true);
  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [notificationsEnabled, setNotificationsEnabled] = useState(true);
  const [badgeMode, setBadgeMode] = useState<DesktopBadgeMode>("priority_and_approvals");
  const [notificationPrivacyMode, setNotificationPrivacyMode] =
    useState<DesktopNotificationPrivacyMode>("summary");
  const [dndUntilEpochMs, setDndUntilEpochMs] = useState<number | null>(null);
  const [notificationPermission, setNotificationPermission] = useState<
    NativeNotificationPermissionState | "checking"
  >("checking");
  const [diagnosticExportMessage, setDiagnosticExportMessage] = useState<string | null>(null);

  const isStandalone = surfaceInfo?.surface === "standalone-desktop";
  const showGeneral = mode === "onboarding" || mode === "settings-general";
  const showNotifications = mode === "onboarding" || mode === "settings-notifications";
  const showDiagnostics = mode === "onboarding" || mode === "settings-diagnostics";

  useEffect(() => {
    if (!active || !isStandalone || !surfaceInfo) return;
    let cancelled = false;
    void fetchDesktopPreferences(surfaceInfo)
      .then((prefs) => {
        if (cancelled || !prefs) return;
        setTrayEnabled(prefs.tray_enabled);
        setAutostartEnabled(prefs.autostart_enabled);
        setNotificationsEnabled(prefs.notifications_enabled);
        setBadgeMode(prefs.badge_mode ?? "priority_and_approvals");
        setNotificationPrivacyMode(prefs.notification_privacy_mode ?? "summary");
        setDndUntilEpochMs(prefs.dnd_until_epoch_ms ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [active, isStandalone, surfaceInfo]);

  useEffect(() => {
    if (
      !active
      || !showNotifications
      || !isStandalone
      || !surfaceInfo?.desktopCapabilities.nativeNotifications
    ) {
      return;
    }
    let cancelled = false;
    setNotificationPermission("checking");
    void getNativeNotificationPermissionState()
      .then((state) => {
        if (!cancelled) setNotificationPermission(state);
      })
      .catch(() => {
        if (!cancelled) setNotificationPermission("unsupported");
      });
    return () => {
      cancelled = true;
    };
  }, [active, showNotifications, isStandalone, surfaceInfo]);

  if (!isStandalone || !surfaceInfo) return null;

  const handleBadgeModeChange = (nextMode: DesktopBadgeMode) => {
    const previous = badgeMode;
    setBadgeMode(nextMode);
    void setDesktopBadgeMode(nextMode, surfaceInfo)
      .then((prefs) => {
        if (prefs) setBadgeMode(prefs.badge_mode ?? nextMode);
      })
      .catch(() => setBadgeMode(previous));
  };

  const handleNotificationPrivacyChange = (nextMode: DesktopNotificationPrivacyMode) => {
    const previous = notificationPrivacyMode;
    setNotificationPrivacyMode(nextMode);
    void setDesktopNotificationPrivacyMode(nextMode, surfaceInfo)
      .then((prefs) => {
        if (prefs) setNotificationPrivacyMode(prefs.notification_privacy_mode ?? nextMode);
      })
      .catch(() => setNotificationPrivacyMode(previous));
  };

  const handleSetDnd = (next: number | null) => {
    const previous = dndUntilEpochMs;
    setDndUntilEpochMs(next);
    void setDesktopDndUntil(next, surfaceInfo)
      .then((prefs) => {
        if (prefs) setDndUntilEpochMs(prefs.dnd_until_epoch_ms ?? next);
      })
      .catch(() => setDndUntilEpochMs(previous));
  };

  const handleToggleDndOneHour = () => {
    const dndActive = dndUntilEpochMs !== null && dndUntilEpochMs > Date.now();
    handleSetDnd(dndActive ? null : Date.now() + 3_600_000);
  };

  const handleNotificationPermissionRequest = () => {
    setNotificationPermission("checking");
    void requestNativeNotificationPermission()
      .then(setNotificationPermission)
      .catch(() => setNotificationPermission("unsupported"));
  };

  const dndActive = dndUntilEpochMs !== null && dndUntilEpochMs > Date.now();

  return (
    <div
      className={mode === "onboarding" ? "onboarding-prefs-group" : "settings-prefs-group"}
      data-testid={mode === "onboarding" ? "standalone-desktop-preferences" : `settings-desktop-${mode}`}
    >
      {mode === "onboarding" && (
        <div className="onboarding-prefs-group__header">
          <h4 className="onboarding-callout-title">桌面端常驻偏好</h4>
        </div>
      )}
      <div className="onboarding-prefs-list">
        {showNotifications && (
          <label className="onboarding-pref-row onboarding-pref-row--select">
            <span className="onboarding-pref-row__meta">
              <span className="onboarding-pref-row__label">应用程序徽标</span>
              <span className="onboarding-pref-row__hint">
                控制 Dock 或任务栏中的未读提醒计数
              </span>
            </span>
            <select
              className="onboarding-pref-select"
              data-testid="standalone-badge-mode"
              aria-label="应用程序徽标计数模式"
              value={badgeMode}
              onChange={(event) => {
                handleBadgeModeChange(event.target.value as DesktopBadgeMode);
              }}
            >
              <option value="priority_and_approvals">高优先级与待审批</option>
              <option value="all_unread">全部未读</option>
              <option value="off">关闭</option>
            </select>
          </label>
        )}

        {showGeneral && surfaceInfo.desktopCapabilities.tray && (
          <label className="onboarding-pref-row">
            <span className="onboarding-pref-row__label">关闭窗口时最小化到系统托盘</span>
            <span className="onboarding-switch">
              <input
                type="checkbox"
                className="onboarding-switch__input"
                checked={trayEnabled}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  setTrayEnabled(enabled);
                  void updateDesktopPreference("tray", enabled, surfaceInfo).catch(() => {});
                }}
              />
              <span className="onboarding-switch__track" aria-hidden="true" />
            </span>
          </label>
        )}

        {showGeneral && surfaceInfo.desktopCapabilities.autostart && (
          <label className="onboarding-pref-row">
            <span className="onboarding-pref-row__label">开机自动启动 {BRAND_DISPLAY_NAME}</span>
            <span className="onboarding-switch">
              <input
                type="checkbox"
                className="onboarding-switch__input"
                checked={autostartEnabled}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  setAutostartEnabled(enabled);
                  void updateDesktopPreference("autostart", enabled, surfaceInfo).catch(() => {});
                }}
              />
              <span className="onboarding-switch__track" aria-hidden="true" />
            </span>
          </label>
        )}

        {showNotifications && surfaceInfo.desktopCapabilities.nativeNotifications && (
          <>
            <label className="onboarding-pref-row">
              <span className="onboarding-pref-row__meta">
                <span className="onboarding-pref-row__label">启用系统新邮件通知</span>
                <span className="onboarding-pref-row__hint">
                  主窗口在前台时仍使用应用内轻提示，不重复弹横幅
                </span>
              </span>
              <span className="onboarding-switch">
                <input
                  type="checkbox"
                  className="onboarding-switch__input"
                  checked={notificationsEnabled}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    setNotificationsEnabled(enabled);
                    void updateDesktopPreference("notifications", enabled, surfaceInfo).catch(() => {});
                    if (enabled) handleNotificationPermissionRequest();
                  }}
                />
                <span className="onboarding-switch__track" aria-hidden="true" />
              </span>
            </label>
            <label className="onboarding-pref-row onboarding-pref-row--select">
              <span className="onboarding-pref-row__meta">
                <span className="onboarding-pref-row__label">通知隐私模式</span>
                <span className="onboarding-pref-row__hint">
                  锁屏或共享屏幕时可隐藏发件人与主题
                </span>
              </span>
              <select
                className="onboarding-pref-select"
                data-testid="standalone-notification-privacy"
                aria-label="通知隐私模式"
                value={notificationPrivacyMode}
                onChange={(event) => {
                  handleNotificationPrivacyChange(
                    event.target.value as DesktopNotificationPrivacyMode,
                  );
                }}
              >
                <option value="summary">显示发件人与主题</option>
                <option value="minimal">锁屏极简隐藏</option>
              </select>
            </label>
            <div className="onboarding-pref-row onboarding-pref-row--action">
              <span className="onboarding-pref-row__meta">
                <span className="onboarding-pref-row__label">免打扰</span>
                <span className="onboarding-pref-row__hint">
                  {dndActive
                    ? "已开启，常规新邮件通知将暂时静音"
                    : "到点前不弹系统通知；登录失效提醒仍会放行"}
                </span>
              </span>
              <div className={mode === "settings-notifications" ? "settings-pref-actions" : undefined}>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  data-testid="standalone-dnd-toggle"
                  onClick={handleToggleDndOneHour}
                >
                  {dndActive ? "取消免打扰" : "免打扰 1 小时"}
                </button>
                {mode === "settings-notifications" && !dndActive && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    data-testid="standalone-dnd-today-rest"
                    onClick={() => handleSetDnd(computeEndOfTodayCstEpochMs())}
                  >
                    今日剩余免打扰
                  </button>
                )}
              </div>
            </div>
            <div className="onboarding-pref-row onboarding-pref-row--action">
              <span className="onboarding-pref-row__meta">
                <span className="onboarding-pref-row__label">系统通知权限</span>
                <span
                  className={`onboarding-pref-row__hint${
                    notificationPermission === "denied"
                      ? " onboarding-pref-row__hint--warning"
                      : ""
                  }`}
                  data-testid="standalone-notification-permission-status"
                >
                  {NOTIFICATION_PERMISSION_COPY[notificationPermission]}
                </span>
              </span>
              {notificationPermission !== "unsupported" && (
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  data-testid="standalone-request-notification-permission"
                  disabled={notificationPermission === "checking"}
                  onClick={handleNotificationPermissionRequest}
                >
                  {notificationPermission === "prompt" ? "允许系统通知" : "重新检查权限"}
                </button>
              )}
            </div>
          </>
        )}

        {showDiagnostics && surfaceInfo.desktopCapabilities.diagnosticExport && (
          <div className="onboarding-pref-row onboarding-pref-row--action">
            <span className="onboarding-pref-row__meta">
              <span className="onboarding-pref-row__label">诊断日志</span>
              {diagnosticExportMessage && (
                <span className="onboarding-callout-text" data-testid="standalone-export-diagnostics-status">
                  {diagnosticExportMessage}
                </span>
              )}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              data-testid="standalone-export-diagnostics"
              onClick={() => {
                void exportDesktopDiagnostics(surfaceInfo)
                  .then((outPath) => {
                    setDiagnosticExportMessage(outPath ? `已导出脱敏诊断日志：${outPath}` : "当前环境不支持导出");
                  })
                  .catch(() => {
                    setDiagnosticExportMessage("导出脱敏诊断日志失败");
                  });
              }}
            >
              导出脱敏诊断日志
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
