import React, { useEffect, useRef, useState } from "react";
import "../styles/onboarding.css";
import { getFocusableElements, isTopmostModalDialog, restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";
import { ONBOARDING_STORAGE_KEY } from "../onboarding-state";
import { UiIcon } from "./ui/SvgIcon";
import { DailyScheduleGuide } from "./DailyScheduleGuide";
import { BRAND_DISPLAY_NAME } from "../brand";
import {
  fetchDesktopPreferences,
  updateDesktopPreference,
  useRuntimeSurface,
  type RuntimeSurfaceInfo,
} from "../utils/hostSurface";

export { ONBOARDING_STORAGE_KEY } from "../onboarding-state";

interface OnboardingModalProps {
  isOpen: boolean;
  manualOpen?: boolean;
  onClose: () => void;
  onOpenSettings?: () => void;
  onViewTodayReport?: () => void;
  todayReportAvailable?: boolean;
  surfaceOverride?: RuntimeSurfaceInfo | null;
}

const STEPS = [
  { id: "morning", shortLabel: "早晨开工", label: "早晨开工" },
  { id: "tracking", shortLabel: "长线跟进", label: "长线跟进" },
  { id: "reading", shortLabel: "长信速读", label: "长信速读" },
  { id: "replying", shortLabel: "从容回复", label: "从容回复" },
  { id: "peaceofmind", shortLabel: "安心保障", label: "安心保障" },
];

export function OnboardingModal({ isOpen, manualOpen = false, onClose, onOpenSettings, onViewTodayReport, todayReportAvailable, surfaceOverride }: OnboardingModalProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [currentStep, setCurrentStep] = useState(0);
  const totalSteps = STEPS.length;
  const { surfaceInfo, loading: surfaceLoading } = useRuntimeSurface(surfaceOverride);
  const showStandaloneDesktopControls = !surfaceLoading && surfaceInfo?.surface === "standalone-desktop";
  const [desktopOnboardingChecked, setDesktopOnboardingChecked] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Focus trap and keyboard shortcuts must wait for the desktop preference
  // gate, otherwise they attach to a modal body that has not rendered yet.
  const modalVisible = isOpen && desktopOnboardingChecked;

  // The desktop shell serves the WebUI from a per-launch ephemeral loopback
  // port, so an origin-scoped localStorage flag cannot survive a relaunch.
  // Check the durable desktop preference before showing the guide and mark
  // the guide as seen there as well. Browser WebUI keeps using localStorage.
  useEffect(() => {
    if (!isOpen) {
      setDesktopOnboardingChecked(false);
      return;
    }
    if (manualOpen) {
      setDesktopOnboardingChecked(true);
      return;
    }
    if (surfaceLoading) return;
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
  }, [isOpen, manualOpen, surfaceLoading, surfaceInfo]);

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

  useEffect(() => {
    if (!modalVisible) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = cardRef.current ? getFocusableElements(cardRef.current) : [];
    focusable[0]?.focus({ preventScroll: true });

    const trapTabKey = (event: KeyboardEvent) => {
      if (!isTopmostModalDialog(cardRef.current)) return;
      trapFocusInContainer(cardRef.current, event);
    };

    window.addEventListener("keydown", trapTabKey);
    return () => {
      window.removeEventListener("keydown", trapTabKey);
      restoreFocusSafely(previousFocus);
    };
  }, [modalVisible]);

  useEffect(() => {
    if (!modalVisible) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isTopmostModalDialog(cardRef.current)) return;
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        handleComplete();
      } else if (e.target instanceof HTMLElement && e.target.closest("input, select, textarea, [contenteditable=true]")) {
        return;
      } else if (e.key === "ArrowRight") {
        if (currentStep < totalSteps - 1) setCurrentStep((prev) => prev + 1);
      } else if (e.key === "ArrowLeft") {
        if (currentStep > 0) setCurrentStep((prev) => prev - 1);
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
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
                    <h3 className="onboarding-feature-title">随时重新查阅上手指南</h3>
                    <p className="onboarding-feature-desc">
                      可随时在「偏好设置」或「帮助」菜单中重新调阅本教程。
                    </p>
                  </div>
                </div>

                <div className="onboarding-feature-item onboarding-feature-item--action-row">
                  <div className="onboarding-feature-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="3" />
                      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                    </svg>
                  </div>
                  <div className="onboarding-feature-body">
                    <h3 className="onboarding-feature-title">更多外观、桌面与规则配置</h3>
                    <p className="onboarding-feature-desc">
                      外观主题、桌面托盘、通知免打扰、账户同步、优先级规则与收件人保护已统一收口至「偏好设置（⌘,）」。
                    </p>
                  </div>
                  {onOpenSettings && (
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary onboarding-feature-action"
                      data-testid="onboarding-open-settings"
                      onClick={() => {
                        handleComplete();
                        onOpenSettings();
                      }}
                    >
                      打开偏好设置
                    </button>
                  )}
                </div>
              </div>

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
