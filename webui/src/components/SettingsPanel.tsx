import React, { useCallback, useEffect, useRef, useState } from "react";
import { resolveDesktopPlatform } from "../embed-mode";
import { APP_VERSION } from "../version";
import { BRAND_DISPLAY_NAME } from "../brand";
import type { SystemStatus } from "../types";
import type { HeaderUpdateBadge } from "./Header";
import { Callout, Kbd, PageHeaderPortal, StatusBadge } from "./ui";
import { HOTKEY_SECTIONS } from "./HotkeysHelpModal";
import { ServiceStatusPanel } from "./ServiceStatusPanel";
import { PriorityRulesPanel } from "./PriorityRulesPanel";
import { ProtectedRecipientsPanel } from "./ProtectedRecipientsPanel";
import { DesktopPreferencesSection } from "./DesktopPreferencesSection";
import {
  exportDesktopDiagnostics,
  fetchDesktopIntegrationStatus,
  hasTauriBridge,
  retryDesktopIntegration,
  useRuntimeSurface,
  type DesktopIntegrationStatus,
  type DesktopUpdateSnapshot,
  type RuntimeSurfaceInfo,
} from "../utils/hostSurface";
import {
  applyAppearanceMode,
  getSystemTheme,
  readStoredAppearanceMode,
  subscribeAppearanceChanges,
  type AppearanceMode,
  type ResolvedTheme,
} from "../utils/appearance";
import "../styles/settings.css";

export type SettingsSection =
  | "general"
  | "notifications"
  | "account"
  | "rules"
  | "integration"
  | "shortcuts";

export interface SettingsPanelProps {
  initialSection?: SettingsSection;
  initialRulesTab?: "priority" | "protected";
  accountFocus?: "activity" | null;
  accountFocusNonce?: number;
  returnLabel?: string;
  onBack: () => void;
  onSectionChange?: (section: SettingsSection, rulesTab?: "priority" | "protected") => void;
  onNavigateWorkspace?: () => void;
  onLogin?: () => void;
  onRetrySync?: (type: "fetch" | "fetchSent") => void;
  onStatusChange?: (status: SystemStatus) => void;
  onHistoryApplied?: () => void;
  onNavigationGuardChange?: (guard: (() => Promise<boolean>) | null) => void;
  onOpenUpdate?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onOpenOnboarding?: () => void;
  desktopUpdateManaged?: boolean;
  desktopUpdateState?: DesktopUpdateSnapshot | null;
  desktopUpdateRestarting?: boolean;
  onCheckDesktopUpdate?: (downloadNow?: boolean) => void;
  onRestartToUpdate?: () => void;
  syncRunning?: boolean;
  activeJobType?: "fetch" | "fetchSent" | null;
  updateBadge?: HeaderUpdateBadge | null;
  appearanceMode?: AppearanceMode;
  onAppearanceModeChange?: (mode: AppearanceMode) => void;
  surfaceOverride?: RuntimeSurfaceInfo | null;
}

const SETTINGS_NAV: ReadonlyArray<{ id: SettingsSection; label: string; description: string }> = [
  { id: "general", label: "通用与桌面", description: "托盘、自启动与桌面体验" },
  { id: "notifications", label: "通知与免打扰", description: "徽标、隐私模式与系统权限" },
  { id: "account", label: "账户与同步", description: "邮箱会话、增量同步与日志" },
  { id: "rules", label: "规则与保护", description: "优先级规则与收件人保护名单" },
  { id: "integration", label: "AI 与宿主集成", description: "CLI Wrapper、Skills 与 DSH 插件" },
  { id: "shortcuts", label: "快捷键与更新", description: "键盘速查、版本与发行信息" },
];

function getGeneralOverviewLinks(isStandaloneDesktop: boolean): ReadonlyArray<{
  id: SettingsSection;
  label: string;
  summary: string;
  tone: "success" | "info";
}> {
  return [
    {
      id: "notifications",
      label: "通知与免打扰",
      summary: isStandaloneDesktop ? "应用徽标、锁屏隐私模式与免打扰时段" : "浏览器模式下仅启用应用内轻提示",
      tone: "success",
    },
    {
      id: "account",
      label: "账户与同步",
      summary: "邮箱会话状态、增量同步健康与任务日志",
      tone: "success",
    },
    {
      id: "rules",
      label: "规则与保护",
      summary: "优先级规则与历史重算、受保护收件人名单",
      tone: "info",
    },
    {
      id: "integration",
      label: "AI 与宿主集成",
      summary: isStandaloneDesktop
        ? "CLI Wrapper、Skills、DSH 插件与脱敏诊断导出"
        : "查看 CLI 与 DSH 接入说明（桌面 App 支持一键重检与诊断导出）",
      tone: "success",
    },
  ];
}

const INTEGRATION_STATE_LABEL: Record<string, string> = {
  ready: "已就绪",
  attention: "需关注",
  degraded: "已降级",
  conflict: "存在冲突",
  missing: "未安装",
  installed: "已安装",
  synced: "已同步",
  served_by_bundle: "随包提供",
};

function formatIntegrationState(status: string | undefined | null): string {
  if (!status) return "未知";
  return INTEGRATION_STATE_LABEL[status] ?? status;
}

function getIntegrationTone(status: string | undefined | null): "success" | "warning" | "danger" | "neutral" {
  if (status === "ready" || status === "installed" || status === "synced" || status === "served_by_bundle") {
    return "success";
  }
  if (status === "attention" || status === "degraded" || status === "missing") return "warning";
  if (status === "conflict" || status === "failed" || status === "error") return "danger";
  return "neutral";
}

function getUpdateSummary(updateBadge: HeaderUpdateBadge | null | undefined): string {
  if (!updateBadge) return `当前版本 ${APP_VERSION}`;
  switch (updateBadge.kind) {
    case "available":
      return `发现新版本 ${updateBadge.version ? `v${updateBadge.version}` : ""}`.trim();
    case "checking":
      return "正在检查更新…";
    case "running":
      return updateBadge.statusLabel || "正在更新…";
    case "resumable":
      return "存在待继续的更新任务";
    case "ready":
      return "新版本已就绪，待刷新生效";
    case "migration":
      return "目标版本需执行数据迁移";
    case "needs_support":
      return "更新状态需人工协助";
    default:
      return `当前版本 ${APP_VERSION}`;
  }
}

export function SettingsPanel({
  initialSection = "general",
  initialRulesTab = "priority",
  accountFocus = null,
  accountFocusNonce = 0,
  returnLabel = "返回今日",
  onBack,
  onSectionChange,
  onNavigateWorkspace,
  onLogin,
  onRetrySync,
  onStatusChange,
  onHistoryApplied,
  onNavigationGuardChange,
  onOpenUpdate,
  onOpenOnboarding,
  desktopUpdateManaged,
  desktopUpdateState = null,
  desktopUpdateRestarting = false,
  onCheckDesktopUpdate,
  onRestartToUpdate,
  syncRunning = false,
  activeJobType = null,
  updateBadge = null,
  appearanceMode: controlledAppearanceMode,
  onAppearanceModeChange,
  surfaceOverride,
}: SettingsPanelProps) {
  const { surfaceInfo, loading: surfaceLoading } = useRuntimeSurface(surfaceOverride);
  const isStandaloneDesktop = !surfaceLoading && surfaceInfo?.surface === "standalone-desktop";
  const isDesktopUpdateManaged = desktopUpdateManaged ?? (isStandaloneDesktop && hasTauriBridge());
  const isMacDesktop = isStandaloneDesktop && resolveDesktopPlatform() === "macos";

  const [activeSection, setActiveSection] = useState<SettingsSection>(initialSection);
  const [rulesSubTab, setRulesSubTab] = useState<"priority" | "protected">(initialRulesTab);
  const childGuardRef = useRef<(() => Promise<boolean>) | null>(null);
  const contentPaneRef = useRef<HTMLDivElement | null>(null);

  const [integrationStatus, setIntegrationStatus] = useState<DesktopIntegrationStatus | null>(null);
  const [integrationLoading, setIntegrationLoading] = useState(false);
  const [integrationError, setIntegrationError] = useState<string | null>(null);
  const [retryingIntegration, setRetryingIntegration] = useState(false);
  const [diagMessage, setDiagMessage] = useState<string | null>(null);
  const [localAppearanceMode, setLocalAppearanceMode] = useState<AppearanceMode>(() => readStoredAppearanceMode());
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => getSystemTheme());

  const currentAppearanceMode = controlledAppearanceMode ?? localAppearanceMode;

  useEffect(() => subscribeAppearanceChanges(({ mode, systemTheme: nextSystem }) => {
    setLocalAppearanceMode(mode);
    setSystemTheme(nextSystem);
  }), []);

  const handleSelectAppearance = (mode: AppearanceMode) => {
    setLocalAppearanceMode(mode);
    if (onAppearanceModeChange) {
      onAppearanceModeChange(mode);
    } else {
      applyAppearanceMode(mode);
    }
  };

  useEffect(() => {
    setActiveSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    setRulesSubTab(initialRulesTab);
  }, [initialRulesTab]);

  useEffect(() => {
    if (activeSection === "account" && accountFocus === "activity") return;
    if (contentPaneRef.current) {
      contentPaneRef.current.scrollTop = 0;
    }
  }, [activeSection, rulesSubTab, accountFocus]);

  const handleChildGuardChange = useCallback(
    (guard: (() => Promise<boolean>) | null) => {
      childGuardRef.current = guard;
      onNavigationGuardChange?.(guard);
    },
    [onNavigationGuardChange],
  );

  useEffect(() => {
    if (activeSection !== "rules") {
      childGuardRef.current = null;
      onNavigationGuardChange?.(null);
    }
  }, [activeSection, onNavigationGuardChange]);

  useEffect(() => {
    return () => {
      childGuardRef.current = null;
      onNavigationGuardChange?.(null);
    };
  }, [onNavigationGuardChange]);

  const confirmLeaveCurrentChild = useCallback(async () => {
    if (activeSection !== "rules" || !childGuardRef.current) return true;
    try {
      return await childGuardRef.current();
    } catch {
      return false;
    }
  }, [activeSection]);

  const switchSection = useCallback(
    async (next: SettingsSection) => {
      if (next === activeSection) return;
      const allowed = await confirmLeaveCurrentChild();
      if (!allowed) return;
      setActiveSection(next);
      onSectionChange?.(next, next === "rules" ? rulesSubTab : undefined);
    },
    [activeSection, confirmLeaveCurrentChild, onSectionChange, rulesSubTab],
  );

  const switchRulesSubTab = useCallback(
    async (next: "priority" | "protected") => {
      if (next === rulesSubTab) return;
      const allowed = await confirmLeaveCurrentChild();
      if (!allowed) return;
      setRulesSubTab(next);
      onSectionChange?.("rules", next);
    },
    [rulesSubTab, confirmLeaveCurrentChild, onSectionChange],
  );

  const loadIntegration = useCallback(async () => {
    if (!isStandaloneDesktop || !surfaceInfo) return;
    setIntegrationLoading(true);
    setIntegrationError(null);
    try {
      const next = await fetchDesktopIntegrationStatus(surfaceInfo);
      setIntegrationStatus(next);
    } catch {
      setIntegrationError("无法读取本机 AI 接入状态");
    } finally {
      setIntegrationLoading(false);
    }
  }, [isStandaloneDesktop, surfaceInfo]);

  useEffect(() => {
    if (activeSection !== "integration" || !isStandaloneDesktop) return;
    void loadIntegration();
  }, [activeSection, isStandaloneDesktop, loadIntegration]);

  const handleRetryIntegration = async () => {
    if (!isStandaloneDesktop || !surfaceInfo) return;
    setRetryingIntegration(true);
    setIntegrationError(null);
    try {
      const result = await retryDesktopIntegration(surfaceInfo);
      setIntegrationStatus(result);
    } catch {
      setIntegrationError("重新检查本机 AI 接入失败");
    } finally {
      setRetryingIntegration(false);
    }
  };

  const handleExportDiagnostics = async () => {
    if (!isStandaloneDesktop || !surfaceInfo) return;
    try {
      const outPath = await exportDesktopDiagnostics(surfaceInfo);
      setDiagMessage(outPath ? `已导出脱敏诊断日志：${outPath}` : "当前环境不支持导出诊断日志");
    } catch {
      setDiagMessage("导出脱敏诊断日志失败");
    }
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) {
      return;
    }
    event.preventDefault();
    const index = SETTINGS_NAV.findIndex((item) => item.id === activeSection);
    let nextIndex = index;
    if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = SETTINGS_NAV.length - 1;
    else if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % SETTINGS_NAV.length;
    } else {
      nextIndex = (index - 1 + SETTINGS_NAV.length) % SETTINGS_NAV.length;
    }
    const target = SETTINGS_NAV[nextIndex];
    void switchSection(target.id);
    const btn = event.currentTarget.querySelector<HTMLButtonElement>(`[data-settings-tab="${target.id}"]`);
    btn?.focus();
  };

  const activeMeta = SETTINGS_NAV.find((item) => item.id === activeSection) ?? SETTINGS_NAV[0];

  const headerLeading = (
    <div className="settings-header-leading">
      <button
        type="button"
        className="btn btn-sm btn-ghost settings-back-btn"
        data-testid="settings-back-btn"
        onClick={onBack}
      >
        <span aria-hidden="true">←</span>
        <span>{returnLabel}</span>
      </button>
      <span className="settings-header-divider" aria-hidden="true" />
      <h1 className="settings-header-title ui-header-title">偏好设置</h1>
    </div>
  );

  const headerTrailing = (
    <div className="settings-header-trailing">
      <span className="settings-version-pill ui-header-pill" aria-label={`当前版本 ${APP_VERSION}`}>
        {APP_VERSION}
      </span>
      {!isDesktopUpdateManaged && onOpenUpdate && (
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          data-testid="settings-check-update-btn"
          onClick={onOpenUpdate}
        >
          检查更新
        </button>
      )}
    </div>
  );

  return (
    <section className="settings-page" data-testid="settings-page" aria-label="偏好设置">
      <PageHeaderPortal leading={headerLeading} trailing={headerTrailing} className="settings-header-portal" />

      <div className="settings-layout">
        <aside className="settings-nav-pane" aria-label="设置分类">
          <div
            className="settings-nav-list"
            role="tablist"
            aria-orientation="vertical"
            aria-label="偏好设置分类"
            onKeyDown={handleTabKeyDown}
          >
            {SETTINGS_NAV.map((item) => {
              const selected = item.id === activeSection;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  data-settings-tab={item.id}
                  data-testid={`settings-tab-${item.id}`}
                  className={`settings-nav-item${selected ? " settings-nav-item--active" : ""}`}
                  onClick={() => void switchSection(item.id)}
                >
                  <span className="settings-nav-item__label">{item.label}</span>
                  <span className="settings-nav-item__desc">{item.description}</span>
                </button>
              );
            })}
          </div>
        </aside>

        <div ref={contentPaneRef} className="settings-content-pane" role="tabpanel" aria-label={activeMeta.label}>
          {activeSection === "general" && (
            <div className="settings-canvas">
              <div className="settings-section-head">
                <h2>通用与桌面</h2>
                <p>管理窗口常驻行为、外观主题与上手引导；通知、同步、规则与 AI 集成各自归入左侧独立分区，不再多处重复配置。</p>
              </div>

              {isStandaloneDesktop ? (
                <section className="settings-card" aria-label="桌面常驻行为">
                  <h3 className="settings-card__title">桌面常驻行为</h3>
                  <DesktopPreferencesSection
                    mode="general"
                    surfaceInfo={surfaceInfo}
                    active={activeSection === "general"}
                  />
                </section>
              ) : (
                <section className="settings-card" data-testid="settings-browser-notice">
                  <h3 className="settings-card__title">当前运行于浏览器 / CLI 模式</h3>
                  <p className="settings-card__desc">
                    系统托盘、开机自启与原生菜单栏图标仅在独立桌面 App 中可用；账户同步、规则治理与快捷键速查均可在当前界面直接操作。
                  </p>
                </section>
              )}

              <section className="settings-card">
                <h3 className="settings-card__title">外观、菜单栏与上手引导</h3>
                <div className="settings-info-row">
                  <div className="settings-info-row__meta">
                    <span className="settings-info-row__label">应用外观</span>
                    <span className="settings-info-row__hint">
                      跟随系统时自动响应操作系统深浅色切换（当前系统：{systemTheme === "dark" ? "深色" : "浅色"}）。
                    </span>
                  </div>
                  <div
                    className="settings-segmented"
                    role="radiogroup"
                    aria-label="应用外观"
                    data-testid="settings-appearance-control"
                  >
                    {(
                      [
                        { id: "system", label: `跟随系统` },
                        { id: "light", label: "浅色" },
                        { id: "dark", label: "深色" },
                      ] as const
                    ).map((option) => {
                      const active = currentAppearanceMode === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-testid={`settings-appearance-${option.id}`}
                          className={`settings-segmented__item${active ? " settings-segmented__item--active" : ""}`}
                          onClick={() => handleSelectAppearance(option.id)}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                {isMacDesktop && (
                  <div className="settings-info-row">
                    <div className="settings-info-row__meta">
                      <span className="settings-info-row__label">macOS 菜单栏自适应单色模板图标</span>
                      <span className="settings-info-row__hint">
                        桌面端默认启用纯黑 Alpha 模板图标，自动适配浅色/深色菜单栏；存在会话或连接异常时在右上角渲染镂空警示圆点。
                      </span>
                    </div>
                    <StatusBadge tone="success" size="md" shape="pill">已启用</StatusBadge>
                  </div>
                )}
                <div className="settings-info-row">
                  <div className="settings-info-row__meta">
                    <span className="settings-info-row__label">交互引导与快捷键</span>
                    <span className="settings-info-row__hint">
                      上手指南仅保留工作流教学，不再内置重复的桌面偏好与诊断导出表单；可按 <Kbd size="sm">?</Kbd> 查看全部快捷键。
                    </span>
                  </div>
                  <div className="settings-pref-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => void switchSection("shortcuts")}
                    >
                      查看快捷键
                    </button>
                    {onOpenOnboarding && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        data-testid="settings-open-onboarding"
                        onClick={onOpenOnboarding}
                      >
                        打开上手指南
                      </button>
                    )}
                  </div>
                </div>
              </section>

              <section className="settings-card" aria-label="其他配置分区导览">
                <div className="settings-card__head">
                  <h3 className="settings-card__title">其他配置分区</h3>
                  <span className="settings-info-row__hint">旧设置路由会自动重定向至此</span>
                </div>
                {getGeneralOverviewLinks(isStandaloneDesktop).map((item) => (
                  <div className="settings-info-row" key={item.id}>
                    <div className="settings-overview-row-lead">
                      <span
                        className={`settings-overview-dot settings-overview-dot--${item.tone}`}
                        aria-hidden="true"
                      />
                      <span className="settings-info-row__label">{item.label}</span>
                      <span className="settings-info-row__hint">{item.summary}</span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      data-testid={`settings-overview-jump-${item.id}`}
                      onClick={() => void switchSection(item.id)}
                    >
                      前往配置 →
                    </button>
                  </div>
                ))}
              </section>
            </div>
          )}

          {activeSection === "notifications" && (
            <div className="settings-canvas">
              <div className="settings-section-head">
                <h2>通知与免打扰</h2>
                <p>控制应用徽标计数、锁屏隐私保护、免打扰时段与系统通知权限</p>
              </div>

              {isStandaloneDesktop ? (
                <section className="settings-card" aria-label="通知与免打扰设置">
                  <h3 className="settings-card__title">提醒策略</h3>
                  <DesktopPreferencesSection
                    mode="notifications"
                    surfaceInfo={surfaceInfo}
                    active={activeSection === "notifications"}
                  />
                </section>
              ) : (
                <section className="settings-card" data-testid="settings-notifications-browser-notice">
                  <h3 className="settings-card__title">浏览器模式下仅启用应用内轻提示</h3>
                  <p className="settings-card__desc">
                    Dock / 任务栏徽标、系统通知权限、锁屏隐私隐藏与免打扰时段仅在独立桌面 App 中生效。
                  </p>
                </section>
              )}
            </div>
          )}

          {activeSection === "account" && (
            <div className="settings-canvas settings-canvas--wide">
              <ServiceStatusPanel
                embedded
                onLogin={onLogin}
                onRetrySync={onRetrySync}
                onStatusChange={onStatusChange}
                syncRunning={syncRunning}
                activeJobType={activeJobType}
                initialSection={accountFocus ?? undefined}
                focusNonce={accountFocusNonce}
              />
            </div>
          )}

          {activeSection === "rules" && (
            <div className="settings-canvas settings-canvas--wide">
              <div className="settings-section-head settings-section-head--row">
                <div className="settings-section-head__lead">
                  <h2>规则与保护</h2>
                  <p>统一管理优先级判定规则与收件人保护名单，切换分区时保留未保存守卫。</p>
                </div>
                <div className="settings-segmented" role="tablist" aria-label="规则类别">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rulesSubTab === "priority"}
                    data-testid="settings-rules-tab-priority"
                    className={`settings-segmented__item${rulesSubTab === "priority" ? " settings-segmented__item--active" : ""}`}
                    onClick={() => void switchRulesSubTab("priority")}
                  >
                    优先级规则
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rulesSubTab === "protected"}
                    data-testid="settings-rules-tab-protected"
                    className={`settings-segmented__item${rulesSubTab === "protected" ? " settings-segmented__item--active" : ""}`}
                    onClick={() => void switchRulesSubTab("protected")}
                  >
                    收件人保护
                  </button>
                </div>
              </div>

              {rulesSubTab === "priority" ? (
                <PriorityRulesPanel
                  embedded
                  onHistoryApplied={onHistoryApplied}
                  onNavigationGuardChange={handleChildGuardChange}
                />
              ) : (
                <ProtectedRecipientsPanel
                  embedded
                  onNavigationGuardChange={handleChildGuardChange}
                />
              )}

              <div className="settings-boundary-note" data-testid="settings-knowledge-policy-boundary">
                <span>知识自动沉淀「可信来源」策略保留在「知识」工作台右侧抽屉，不在此重复配置。</span>
                {onNavigateWorkspace && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={onNavigateWorkspace}
                  >
                    前往知识工作台 →
                  </button>
                )}
              </div>
            </div>
          )}

          {activeSection === "integration" && (
            <div className="settings-canvas">
              <div className="settings-section-head">
                <h2>AI 与宿主集成</h2>
                <p>查看 {BRAND_DISPLAY_NAME} 随包 CLI Wrapper、宿主 Skill 与 DSH 插件绑定状态，支持一键重检与导出脱敏诊断日志</p>
              </div>

              {!isStandaloneDesktop ? (
                <section className="settings-card" data-testid="settings-integration-browser-notice">
                  <h3 className="settings-card__title">独立桌面 App 管理本机 AI 集成</h3>
                  <p className="settings-card__desc">
                    在浏览器或纯 CLI 模式下不会调用桌面 Shell 的集成收敛接口。如需查看或重检 CLI Wrapper、Skills 与 DSH 插件绑定，请在终端运行 <code>zy-mail doctor --online --json</code> 或打开桌面 App。
                  </p>
                </section>
              ) : (
                <>
                  <section className="settings-card" aria-label="本机集成状态">
                    <div className="settings-card__head">
                      <h3 className="settings-card__title">随包集成收敛状态</h3>
                      <div className="settings-pref-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          data-testid="settings-integration-retry"
                          disabled={retryingIntegration || integrationLoading}
                          aria-busy={retryingIntegration || integrationLoading}
                          onClick={() => void handleRetryIntegration()}
                        >
                          {retryingIntegration ? "正在检查…" : "重新检查接入"}
                        </button>
                      </div>
                    </div>

                    {integrationError && (
                      <Callout tone="danger" live="assertive" compact className="settings-card__error">
                        {integrationError}
                      </Callout>
                    )}

                    {integrationLoading && !integrationStatus ? (
                      <p className="settings-card__desc">正在读取本机集成状态…</p>
                    ) : integrationStatus ? (
                      <div className="settings-integration-grid">
                        <div className="settings-info-row">
                          <div className="settings-info-row__meta">
                            <span className="settings-info-row__label">总体状态</span>
                            <span className="settings-info-row__hint">
                              宿主激活：{integrationStatus.hostActivation || "unknown"}
                            </span>
                          </div>
                          <StatusBadge tone={getIntegrationTone(integrationStatus.status)} size="md" shape="pill">
                            {formatIntegrationState(integrationStatus.status)}
                          </StatusBadge>
                        </div>
                        <div className="settings-info-row">
                          <div className="settings-info-row__meta">
                            <span className="settings-info-row__label">CLI Wrapper（zy-mail）</span>
                            <span className="settings-info-row__hint">
                              {integrationStatus.cli.detail || (integrationStatus.cli.inPath ? "已在 PATH 中可用" : "等待加入 PATH 或重新检查")}
                            </span>
                          </div>
                          <StatusBadge tone={getIntegrationTone(integrationStatus.cli.status)} size="md" shape="pill">
                            {formatIntegrationState(integrationStatus.cli.status)}
                          </StatusBadge>
                        </div>
                        <div className="settings-info-row">
                          <div className="settings-info-row__meta">
                            <span className="settings-info-row__label">宿主 Skills</span>
                            <span className="settings-info-row__hint">
                              {integrationStatus.skills.hosts.length > 0
                                ? `已识别宿主：${integrationStatus.skills.hosts.join("、")}`
                                : integrationStatus.skills.detail || "暂未检测到需同步的宿主副本"}
                            </span>
                          </div>
                          <StatusBadge tone={getIntegrationTone(integrationStatus.skills.status)} size="md" shape="pill">
                            {formatIntegrationState(integrationStatus.skills.status)}
                          </StatusBadge>
                        </div>
                        <div className="settings-info-row">
                          <div className="settings-info-row__meta">
                            <span className="settings-info-row__label">DSH 插件（dsh-mail）</span>
                            <span className="settings-info-row__hint">
                              {integrationStatus.dshPlugin.profiles.length > 0
                                ? `已收敛 profile：${integrationStatus.dshPlugin.profiles.join("、")}`
                                : integrationStatus.dshPlugin.detail || "宿主重启后生效"}
                            </span>
                          </div>
                          <StatusBadge tone={getIntegrationTone(integrationStatus.dshPlugin.status)} size="md" shape="pill">
                            {formatIntegrationState(integrationStatus.dshPlugin.status)}
                          </StatusBadge>
                        </div>
                      </div>
                    ) : (
                      <p className="settings-card__desc">暂无集成状态回执，可点击右上角「重新检查接入」生成。</p>
                    )}
                  </section>

                  {surfaceInfo?.desktopCapabilities.diagnosticExport && (
                    <section className="settings-card" aria-label="脱敏诊断日志">
                      <div className="settings-info-row">
                        <div className="settings-info-row__meta">
                          <span className="settings-info-row__label">导出脱敏诊断日志</span>
                          <span className="settings-info-row__hint" data-testid="settings-diagnostics-status">
                            {diagMessage || "导出内容已剥离邮件正文、令牌与凭据，仅保留排障所需运行摘要。"}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          data-testid="settings-export-diagnostics"
                          onClick={() => void handleExportDiagnostics()}
                        >
                          导出诊断日志
                        </button>
                      </div>
                    </section>
                  )}
                </>
              )}
            </div>
          )}

          {activeSection === "shortcuts" && (
            <div className="settings-canvas">
              <div className="settings-section-head">
                <h2>快捷键与更新</h2>
                <p>查看完整原生菜单与工作台快捷键，核对当前版本与发行更新</p>
              </div>

              <section className="settings-card" aria-label="版本与更新">
                <div className="settings-info-row">
                  <div className="settings-info-row__meta">
                    <span className="settings-info-row__label">{BRAND_DISPLAY_NAME} {APP_VERSION}</span>
                    <span className="settings-info-row__hint" data-testid="settings-update-summary">
                      {isDesktopUpdateManaged
                        ? (() => {
                            const state = desktopUpdateState;
                            if (!state) return "可在右侧手动检查更新，或前往「通用与桌面」设置自动静默下载。";
                            const target = state.targetVersion ? `v${state.targetVersion}` : "新版本";
                            switch (state.phase) {
                              case "ready_to_restart":
                                return `${target} 已下载校验就绪 · 点击立即重启升级，或在下次退出应用时自动完成安装。`;
                              case "applying":
                                return `正在关闭工作台并应用 ${target}…`;
                              case "downloading": {
                                const pct = state.downloadTotalBytes && state.downloadTotalBytes > 0
                                  ? Math.min(100, Math.max(0, Math.round((state.downloadReceivedBytes / state.downloadTotalBytes) * 100)))
                                  : 0;
                                return `正在后台静默下载 ${target}（${pct}%）…`;
                              }
                              case "staging":
                                return `正在校验并暂存 ${target}…`;
                              case "checking":
                                return "正在检查新版本…";
                              case "available":
                                return state.errorMessage
                                  ? `发现新版本 ${target}：${state.errorMessage}`
                                  : state.autoUpdateEnabled
                                    ? `发现新版本 ${target}，正在准备后台静默下载…`
                                    : `发现新版本 ${target}（当前未开启自动静默下载）。`;
                              case "up_to_date":
                                return "当前已是最新版本。";
                              case "unsupported":
                                return state.unsupportedReason || "当前运行环境不支持原地自动升级，请前往 GitHub Releases 手动更新。";
                              case "error":
                                return state.errorMessage || "检查或下载更新失败，请稍后重试。";
                              default:
                                return state.autoUpdateEnabled
                                  ? "自动静默检查已就绪，可随时手动检查更新。"
                                  : "已关闭自动静默下载，可随时手动检查更新。";
                            }
                          })()
                        : `${getUpdateSummary(updateBadge)} · 可点击右侧按钮检查版本并查看更新详情。`}
                    </span>
                  </div>
                  <div className="settings-pref-actions">
                    {isDesktopUpdateManaged ? (
                      <>
                        {desktopUpdateState?.phase === "ready_to_restart" && onRestartToUpdate && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            data-testid="settings-restart-update"
                            disabled={desktopUpdateRestarting}
                            aria-busy={desktopUpdateRestarting}
                            onClick={onRestartToUpdate}
                          >
                            {desktopUpdateRestarting ? "正在重启升级…" : "立即重启升级"}
                          </button>
                        )}
                        {desktopUpdateState?.phase === "available" && onCheckDesktopUpdate && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            data-testid="settings-download-update"
                            onClick={() => onCheckDesktopUpdate(true)}
                          >
                            后台下载 {desktopUpdateState.targetVersion ? `v${desktopUpdateState.targetVersion}` : "新版"}
                          </button>
                        )}
                        {desktopUpdateState?.phase === "unsupported" && desktopUpdateState.releaseUrl && (
                          <a
                            className="btn btn-sm btn-secondary"
                            href={desktopUpdateState.releaseUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            前往下载
                          </a>
                        )}
                        {onCheckDesktopUpdate && desktopUpdateState?.phase !== "ready_to_restart" && desktopUpdateState?.phase !== "applying" && (
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            data-testid="settings-check-update"
                            aria-busy={
                              desktopUpdateState?.phase === "checking"
                              || desktopUpdateState?.phase === "downloading"
                              || desktopUpdateState?.phase === "staging"
                            }
                            disabled={
                              desktopUpdateState?.phase === "checking"
                              || desktopUpdateState?.phase === "downloading"
                              || desktopUpdateState?.phase === "staging"
                            }
                            onClick={() => onCheckDesktopUpdate(false)}
                          >
                            {desktopUpdateState?.phase === "checking"
                              ? "检查中…"
                              : desktopUpdateState?.phase === "downloading"
                                ? "下载中…"
                                : desktopUpdateState?.phase === "staging"
                                  ? "暂存中…"
                                  : desktopUpdateState?.phase === "error"
                                    ? "重试检查"
                                    : "检查更新"}
                          </button>
                        )}
                      </>
                    ) : (
                      onOpenUpdate && (
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          onClick={onOpenUpdate}
                        >
                          查看更新状态
                        </button>
                      )
                    )}
                  </div>
                </div>
              </section>

              <section className="settings-card" aria-label="键盘快捷键速查">
                <h3 className="settings-card__title">键盘快捷键</h3>
                <div className="settings-hotkey-sections">
                  {HOTKEY_SECTIONS.map((section) => (
                    <div className="settings-hotkey-group" key={section.title}>
                      <h4 className="settings-hotkey-group__title">{section.title}</h4>
                      <dl className="settings-hotkey-list">
                        {section.items.map((item) => (
                          <div className="settings-hotkey-row" key={item.keys.join("+")}>
                            <dt className="settings-hotkey-keys">
                              {item.keys.map((key) => (
                                <Kbd key={key}>
                                  {key}
                                </Kbd>
                              ))}
                            </dt>
                            <dd className="settings-hotkey-desc">{item.description}</dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
