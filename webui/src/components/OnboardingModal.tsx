import React, { useEffect, useRef, useState } from "react";
import "../styles/onboarding.css";
import { ONBOARDING_STORAGE_KEY } from "../onboarding-state";
import { UiIcon } from "./ui/SvgIcon";
import { DailyScheduleGuide } from "./DailyScheduleGuide";
import { BRAND_DISPLAY_NAME } from "../brand";
import {
  exportDesktopDiagnostics,
  fetchDesktopPreferences,
  setDesktopBadgeMode,
  setDesktopDndUntil,
  setDesktopNotificationPrivacyMode,
  updateDesktopPreference,
  useRuntimeSurface,
  type DesktopBadgeMode,
  type DesktopNotificationPrivacyMode,
  type RuntimeSurfaceInfo,
} from "../utils/hostSurface";
import {
  getNativeNotificationPermissionState,
  requestNativeNotificationPermission,
  type NativeNotificationPermissionState,
} from "../utils/nativeNotifications";

export { ONBOARDING_STORAGE_KEY } from "../onboarding-state";

interface OnboardingModalProps {
  isOpen: boolean;
  onClose: () => void;
  onViewTodayReport?: () => void;
  todayReportAvailable?: boolean;
  surfaceOverride?: RuntimeSurfaceInfo | null;
}

const STEPS = [
  { id: "morning", shortLabel: "早晨开工", label: "早晨开工" },
  { id: "tracking", shortLabel: "长线跟进", label: "长线跟进" },
  { id: "reading", shortLabel: "长信速读", label: "长信速读" },
  { id: "replying", shortLabel: "从容回复", label: "从容回复" },
  { id: "peaceofmind", shortLabel: "安心保障", label: "安心与隐私" },
];

const NOTIFICATION_PERMISSION_COPY: Record<
  NativeNotificationPermissionState | "checking",
  string
> = {
  checking: "正在检查系统通知权限…",
  granted: "已授权，系统通知可正常送达",
  prompt: "尚未授权。点击右侧按钮后由系统确认",
  denied: "系统已拒绝通知权限。请在系统设置 → 通知中允许“小原 Mail”；未授权期间降级为应用内提示。",
  unsupported: "当前环境无法读取系统通知权限状态",
};

export function OnboardingModal({ isOpen, onClose, onViewTodayReport, todayReportAvailable, surfaceOverride }: OnboardingModalProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [currentStep, setCurrentStep] = useState(0);
  const totalSteps = STEPS.length;
  const { surfaceInfo, loading: surfaceLoading } = useRuntimeSurface(surfaceOverride);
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
  const showStandaloneDesktopControls = !surfaceLoading && surfaceInfo?.surface === "standalone-desktop";
  const [desktopOnboardingChecked, setDesktopOnboardingChecked] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Focus trap and keyboard shortcuts must wait for the desktop preference
  // gate, otherwise they attach to a modal body that has not rendered yet.
  const modalVisible = isOpen && desktopOnboardingChecked;

  useEffect(() => {
    if (!isOpen || !showStandaloneDesktopControls || !surfaceInfo) return;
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
  }, [isOpen, showStandaloneDesktopControls, surfaceInfo]);

  useEffect(() => {
    if (
      !isOpen
      || !showStandaloneDesktopControls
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
  }, [isOpen, showStandaloneDesktopControls, surfaceInfo]);

  // The desktop shell serves the WebUI from a per-launch ephemeral loopback
  // port, so an origin-scoped localStorage flag cannot survive a relaunch.
  // Check the durable desktop preference before showing the guide and mark
  // the guide as seen there as well. Browser WebUI keeps using localStorage.
  useEffect(() => {
    if (!isOpen || surfaceLoading) return;
    if (surfaceInfo?.surface !== "standalone-desktop") {
      setDesktopOnboardingChecked(true);
      return;
    }
    let cancelled = false;
    void fetchDesktopPreferences(surfaceInfo)
      .then((prefs) => {
        if (cancelled) return;
        if (prefs?.onboarding_completed) {
          try {
            localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
          } catch {
            /* ignore storage unavailable */
          }
          onCloseRef.current();
          return;
        }
        setDesktopOnboardingChecked(true);
      })
      .catch(() => {
        if (!cancelled) setDesktopOnboardingChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, surfaceLoading, surfaceInfo]);

  const handleComplete = () => {
    try {
      localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
    } catch {
      /* ignore storage unavailable */
    }
    if (showStandaloneDesktopControls && surfaceInfo) {
      void updateDesktopPreference("onboarding", true, surfaceInfo).catch(() => {});
    }
    onClose();
    setCurrentStep(0);
  };

  const handleNext = () => {
    if (currentStep < totalSteps - 1) {
      setCurrentStep((prev) => prev + 1);
    } else {
      handleComplete();
    }
  };

  const handlePrev = () => {
    if (currentStep > 0) {
      setCurrentStep((prev) => prev - 1);
    }
  };

  const handleBadgeModeChange = (mode: DesktopBadgeMode) => {
    if (!surfaceInfo) return;
    const previous = badgeMode;
    setBadgeMode(mode);
    void setDesktopBadgeMode(mode, surfaceInfo)
      .then((prefs) => {
        if (prefs) setBadgeMode(prefs.badge_mode ?? mode);
      })
      .catch(() => setBadgeMode(previous));
  };

  const handleNotificationPrivacyChange = (mode: DesktopNotificationPrivacyMode) => {
    if (!surfaceInfo) return;
    const previous = notificationPrivacyMode;
    setNotificationPrivacyMode(mode);
    void setDesktopNotificationPrivacyMode(mode, surfaceInfo)
      .then((prefs) => {
        if (prefs) setNotificationPrivacyMode(prefs.notification_privacy_mode ?? mode);
      })
      .catch(() => setNotificationPrivacyMode(previous));
  };

  const handleToggleDnd = () => {
    if (!surfaceInfo) return;
    const dndActive = dndUntilEpochMs !== null && dndUntilEpochMs > Date.now();
    const next = dndActive ? null : Date.now() + 3_600_000;
    const previous = dndUntilEpochMs;
    setDndUntilEpochMs(next);
    void setDesktopDndUntil(next, surfaceInfo)
      .then((prefs) => {
        if (prefs) setDndUntilEpochMs(prefs.dnd_until_epoch_ms ?? next);
      })
      .catch(() => setDndUntilEpochMs(previous));
  };

  const handleNotificationPermissionRequest = () => {
    setNotificationPermission("checking");
    void requestNativeNotificationPermission()
      .then(setNotificationPermission)
      .catch(() => setNotificationPermission("unsupported"));
  };

  useEffect(() => {
    if (!modalVisible) return;

    const previousFocus = document.activeElement;
    const getFocusableElements = () => Array.from(cardRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ) ?? []).filter((element) => !element.hasAttribute("hidden") && element.getAttribute("aria-hidden") !== "true");
    const focusable = getFocusableElements();
    focusable[0]?.focus();

    const trapTabKey = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const elements = getFocusableElements();
      const first = elements[0];
      const last = elements[elements.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }

      const focusIsOutsideCard = !cardRef.current?.contains(document.activeElement);
      if (event.shiftKey && (document.activeElement === first || focusIsOutsideCard)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || focusIsOutsideCard)) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", trapTabKey);
    return () => {
      window.removeEventListener("keydown", trapTabKey);
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, [modalVisible]);

  useEffect(() => {
    if (!modalVisible) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        handleComplete();
      } else if (e.target instanceof HTMLElement && e.target.closest("input, select, textarea, [contenteditable=true]")) {
        return;
      } else if (e.key === "ArrowRight") {
        if (currentStep < totalSteps - 1) setCurrentStep((prev) => prev + 1);
      } else if (e.key === "ArrowLeft") {
        if (currentStep > 0) setCurrentStep((prev) => prev - 1);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [modalVisible, currentStep, totalSteps]);

  if (!modalVisible) return null;

  return (
    <div
      className="onboarding-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleComplete();
      }}
    >
      <div className="onboarding-card" ref={cardRef}>
        {/* Header */}
        <div className="onboarding-header">
          <div className="onboarding-header__top">
            <span className="onboarding-badge">
              <img
                src="/zymail-mail-icon.png"
                alt=""
                width={20}
                height={20}
                className="onboarding-badge__icon"
              />
              {BRAND_DISPLAY_NAME} 职场办公上手指南
            </span>
            <button
              type="button"
              className="btn btn-icon btn-ghost onboarding-close-btn"
              onClick={handleComplete}
              aria-label="关闭指南"
              title="关闭指南 (Esc)"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Interactive Stepper with Capsule Badges */}
          <div className="onboarding-stepper" role="tablist" aria-label="步骤导航">
            {STEPS.map((step, idx) => (
              <button
                key={step.id}
                type="button"
                role="tab"
                aria-selected={idx === currentStep}
                aria-label={`第 ${idx + 1} 步：${step.label}`}
                title={`跳转到第 ${idx + 1} 步：${step.label}`}
                onClick={() => setCurrentStep(idx)}
                className={`onboarding-step-tab${
                  idx === currentStep
                    ? " onboarding-step-tab--active"
                    : idx < currentStep
                      ? " onboarding-step-tab--done"
                      : ""
                }`}
              >
                <span className="onboarding-step-tab__label">
                  0{idx + 1} {step.shortLabel}
                </span>
                <span className="onboarding-step-tab__track" />
              </button>
            ))}
          </div>
        </div>

        {/* Body based on currentStep */}
        <div className="onboarding-body">
          {/* Step 1: 早晨开工 · 清晰聚焦 */}
          {currentStep === 0 && (
            <section aria-label="早晨开工，告别信息轰炸">
              <h2 id="onboarding-dialog-title" className="onboarding-step-title">
                早晨开工：告别信息轰炸，只看今日必办
              </h2>
              <DailyScheduleGuide
                onSkip={handleComplete}
                todayReportAvailable={todayReportAvailable}
                onViewReport={onViewTodayReport && (() => {
                  handleComplete();
                  onViewTodayReport();
                })}
              />
              <p className="onboarding-step-subtitle">
                上班打开邮箱，不再被琐碎通知打乱节奏。系统已自动替你梳理优先级：
              </p>

              <div className="onboarding-diagram-container">
                <div className="onboarding-diagram-row">
                  <span className="onboarding-diagram-tag onboarding-diagram-tag--today">今天要做</span>
                  <span className="onboarding-diagram-text">
                    今天到期、已逾期或你设定的必办事项。<strong>上班先看这里，下班前努力清空。</strong>
                  </span>
                </div>
                <div className="onboarding-diagram-row">
                  <span className="onboarding-diagram-tag onboarding-diagram-tag--review">新进展</span>
                  <span className="onboarding-diagram-text">
                    关注的邮件收到新答复，或收到直接来信。<strong>确认后即可平息红点提醒。</strong>
                  </span>
                </div>
                <div className="onboarding-diagram-row">
                  <span className="onboarding-diagram-tag onboarding-diagram-tag--tracking">持续跟踪</span>
                  <span className="onboarding-diagram-text">
                    稍后推进或在等对方回复的项目。<strong>平时安静放着，绝不打扰今天精力。</strong>
                  </span>
                </div>
              </div>

              <div className="onboarding-gesture-list">
                <div className="onboarding-gesture-card">
                  <div className="onboarding-gesture-header">
                    <span className="onboarding-gesture-label--done">✓ 事情办完了？点「完成」</span>
                  </div>
                  <p className="onboarding-gesture-detail">
                    随手勾掉即刻移出今日视图，进度实时推进，心里格外踏实。
                  </p>
                </div>
                <div className="onboarding-gesture-card">
                  <div className="onboarding-gesture-header">
                    <span className="onboarding-gesture-label--snooze">
                      <UiIcon name="clock" size={14} /> 今天顾不上？点「稍后提醒」
                    </span>
                  </div>
                  <p className="onboarding-gesture-detail">
                    推迟到明天并自动隐身，次日早晨准时重新浮现提醒。
                  </p>
                </div>
              </div>
            </section>
          )}

          {/* Step 2: 长线跟进 · 不用肉眼死盯 */}
          {currentStep === 1 && (
            <section aria-label="长线跟进，雷达守护">
              <h2 id="onboarding-dialog-title" className="onboarding-step-title">
                长线跟进：在等对方答复？雷达替你守护
              </h2>
              <p className="onboarding-step-subtitle">
                跨部门协作经常卡在“等反馈”。不用自己建表格备忘，有动态自动提醒：
              </p>

              <div className="onboarding-card-grid">
                <div className="onboarding-feature-item onboarding-feature-item--accent">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="10" />
                      <polyline points="12 6 12 12 16 14" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">对方回信，自动拍拍你</h3>
                    <p className="onboarding-feature-desc">
                      跟踪事项一旦收到新邮件，系统敏锐捕捉，立即升入“新进展”让你确认。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item onboarding-feature-item--highlight">
                  <div className="onboarding-feature-icon onboarding-feature-icon--green">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">有空想提前办？点「安排今天」</h3>
                    <p className="onboarding-feature-desc">
                      随时浏览跟踪列表，看中哪件顺手推进，点一下立即排入今日清单。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <rect width="18" height="18" x="3" y="3" rx="2" />
                      <path d="M9 12l2 2 4-4" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">闭环结案点「结束跟踪」</h3>
                    <p className="onboarding-feature-desc">
                      事项办结一键结束，如有未完待办还会贴心提醒，绝无粗心遗漏。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item">
                  <div className="onboarding-feature-icon onboarding-feature-icon--amber">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">工作日智能巡检</h3>
                    <p className="onboarding-feature-desc">
                      工作时间内按计划巡检，发现紧急加急信会通过你配置的通知渠道（如飞书）即时提醒，重要消息不漏网。
                    </p>
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* Step 3: 长信速读 · AI 替你把关 */}
          {currentStep === 2 && (
            <section aria-label="长信速读，AI 提炼重点">
              <h2 id="onboarding-dialog-title" className="onboarding-step-title">
                长信速读：像聊天一样顺畅，长文请 AI 提炼
              </h2>
              <p className="onboarding-step-subtitle">
                面对盖楼几十层的讨论或冗长通报，不再需要逐字硬啃：
              </p>

              <div className="onboarding-card-grid">
                <div className="onboarding-feature-item onboarding-feature-item--accent">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">同一话题合并为聊天流</h3>
                    <p className="onboarding-feature-desc">
                      往来发言按时间顺畅展开，前因后果与各方意见一目了然。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item onboarding-feature-item--highlight">
                  <div className="onboarding-feature-icon onboarding-feature-icon--green">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">交给 AI 提炼核心要点</h3>
                    <p className="onboarding-feature-desc">
                      一键交给 Agent 分析，快速提炼“要我交什么”与“截止时间”。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">附件就地即点即看</h3>
                    <p className="onboarding-feature-desc">
                      图片、纯文本及文档表格解析摘要本地秒开预览，大文件按需下载，无需频繁翻找桌面。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="11" cy="11" r="8" />
                      <line x1="21" y1="21" x2="16.65" y2="16.65" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">秒级搜索，断网可用</h3>
                    <p className="onboarding-feature-desc">
                      电脑本地建立专属索引，搜索发件人、事项词即刻精准定位。
                    </p>
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* Step 4: 从容回复 · 绝不发错 */}
          {currentStep === 3 && (
            <section aria-label="从容回复，严谨防发错">
              <h2 id="onboarding-dialog-title" className="onboarding-step-title">
                从容回复：带齐背景上文，先看预览再发出
              </h2>
              <p className="onboarding-step-subtitle">
                对外联络与汇报容不得半点疏漏。多重防错把关，守护职场专业声誉：
              </p>

              <div className="onboarding-card-grid">
                <div className="onboarding-feature-item onboarding-feature-item--highlight">
                  <div className="onboarding-feature-icon onboarding-feature-icon--green">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M9 11l3 3L22 4" />
                      <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">回复自动带齐上下文</h3>
                    <p className="onboarding-feature-desc">
                      自动保留完整往来历史与引用签名，收信人一目了然，沟通严谨得体。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item onboarding-feature-item--accent">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">先存草稿，手抖不误发</h3>
                    <p className="onboarding-feature-desc">
                      所有起草均安全保存在本地草稿箱，反复斟酌修改，满意后再发。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item">
                  <div className="onboarding-feature-icon onboarding-feature-icon--indigo">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                      <polyline points="14 2 14 8 20 8" />
                      <line x1="16" y1="13" x2="8" y2="13" />
                      <line x1="16" y1="17" x2="8" y2="17" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">你亲自点确认才正式发出</h3>
                    <p className="onboarding-feature-desc">
                      发出前必须弹出完整预览，审阅收件人与内容无误后才投递。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="10" />
                      <path d="m9 12 2 2 4-4" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">发出后自动闭环销项</h3>
                    <p className="onboarding-feature-desc">
                      回复成功后，对应待办自动更新为“已处理”，无需手动划掉。
                    </p>
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* Step 5: 安心保障 · 数据全在本地 */}
          {currentStep === 4 && (
            <section aria-label="商业隐私与使用技巧">
              <h2 id="onboarding-dialog-title" className="onboarding-step-title">
                安心保障：商业秘密不出电脑，不搞乱手机邮箱
              </h2>
              <p className="onboarding-step-subtitle">
                作为每日重度依赖的邮件系统，从底层构筑合规与安全防线：
              </p>

              <div className="onboarding-card-grid">
                <div className="onboarding-feature-item onboarding-feature-item--highlight">
                  <div className="onboarding-feature-icon onboarding-feature-icon--green">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">数据默认留在你电脑本地</h3>
                    <p className="onboarding-feature-desc">
                      邮件、通讯录与待办默认保存在本机硬盘；仅当你开启飞书通知、任务同步或云端 Agent 分析等增强项时，相关摘要才会发送到对应服务。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item onboarding-feature-item--accent">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <rect width="20" height="16" x="2" y="4" rx="2" />
                      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">绝不擅自更改已读状态</h3>
                    <p className="onboarding-feature-desc">
                      电脑端查看不改变服务器真实状态，下班手机查阅原汁原味，不漏信。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                      <line x1="16" y1="13" x2="8" y2="13" />
                      <line x1="16" y1="17" x2="8" y2="17" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">晨间日报的运行时间由你安排</h3>
                    <p className="onboarding-feature-desc">
                      在「早晨开工」查看设置消息，在常用 Agent 的聊天框里请它创建定时任务。日报生成后，在「今日聚焦」阅读。
                    </p>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setCurrentStep(0)}>前往早晨开工</button>
                  </div>
                </div>

                <div className="onboarding-feature-item">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">右上角「指南」随时查阅</h3>
                    <p className="onboarding-feature-desc">
                      任何时候遗忘功能，点击右上角「指南」按钮即可重新调阅本教程。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H11v16H6.5A2.5 2.5 0 0 0 4 21.5z" />
                      <path d="M20 5.5A2.5 2.5 0 0 0 17.5 3H13v16h4.5a2.5 2.5 0 0 1 2.5 2.5z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="onboarding-feature-title">左侧导航还有更多入口</h3>
                    <p className="onboarding-feature-desc">
                      知识、行动项、同步记录与优先级规则都在左侧导航，随时切换使用。
                    </p>
                  </div>
                </div>
              </div>

              {showStandaloneDesktopControls && (
                <div className="onboarding-prefs-group" data-testid="standalone-desktop-preferences">
                  <div className="onboarding-prefs-group__header">
                    <h4 className="onboarding-callout-title">桌面端常驻偏好（仅独立桌面端）</h4>
                  </div>
                  <div className="onboarding-prefs-list">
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
                    {surfaceInfo?.desktopCapabilities.tray && (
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
                    {surfaceInfo?.desktopCapabilities.autostart && (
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
                    {surfaceInfo?.desktopCapabilities.nativeNotifications && (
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
                              {dndUntilEpochMs !== null && dndUntilEpochMs > Date.now()
                                ? "已开启，常规新邮件通知将暂时静音"
                                : "到点前不弹系统通知；登录失效提醒仍会放行"}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            data-testid="standalone-dnd-toggle"
                            onClick={handleToggleDnd}
                          >
                            {dndUntilEpochMs !== null && dndUntilEpochMs > Date.now()
                              ? "取消免打扰"
                              : "免打扰 1 小时"}
                          </button>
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
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            data-testid="standalone-request-notification-permission"
                            disabled={notificationPermission === "checking"}
                            onClick={handleNotificationPermissionRequest}
                          >
                            {notificationPermission === "prompt" ? "允许系统通知" : "重新检查权限"}
                          </button>
                        </div>
                      </>
                    )}
                    {surfaceInfo?.desktopCapabilities.diagnosticExport && (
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
              )}

              <div className="onboarding-callout">
                <span className="onboarding-callout-icon"><UiIcon name="rocket" size={20} /></span>
                <div>
                  <h4 className="onboarding-callout-title">准备好体验清晰从容的邮件办公了吗？</h4>
                  <p className="onboarding-callout-text">
                    点击下方“开启高效办公”，即刻开始清理你今天的 <strong>「今天要做」</strong> 清单！
                  </p>
                </div>
              </div>
            </section>
          )}
        </div>

        {/* Footer Controls */}
        <div className="onboarding-footer">
          <div className="onboarding-footer-left">
            <div className="onboarding-footer-step-text">
              <span>0{currentStep + 1} / 0{totalSteps}</span>
              <span className="onboarding-footer-dot" aria-hidden="true">·</span>
              <span className="onboarding-footer-step-name">
                {STEPS[currentStep].label}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-ghost onboarding-footer-skip-btn"
              onClick={handleComplete}
            >
              跳过指南
            </button>
          </div>

          <div className="onboarding-btn-group">
            {currentStep > 0 && (
              <button type="button" className="btn btn-secondary btn-lg" onClick={handlePrev}>
                上一步
              </button>
            )}

            <button type="button" className="btn btn-primary btn-lg" onClick={handleNext}>
              {currentStep < totalSteps - 1 ? "下一步 →" : "开启高效办公 →"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
