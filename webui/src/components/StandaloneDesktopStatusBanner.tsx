import React, { useEffect, useRef, useState } from "react";
import {
  confirmLegacyCliTakeover,
  exportDesktopDiagnostics,
  fetchDesktopRuntimeStatus,
  harvestNativeLoginFromAuthWindow,
  openCoremailLoginWebview,
  subscribeAuthWindowState,
  useRuntimeSurface,
  type DesktopRuntimeSnapshot,
  type RuntimeSurfaceInfo,
} from "../utils/hostSurface";

export interface StandaloneDesktopStatusBannerProps {
  surfaceOverride?: RuntimeSurfaceInfo | null;
}

/**
 * Displays standalone-desktop-only runtime banners covering all user journeys:
 * - New user (first-time setup with auto-close & auto-start after login)
 * - Existing / returning user (saved profile expired re-auth preserving local mail)
 * - Legacy 1.29.0 CLI LaunchAgent / Scheduled Task takeover confirmation (zero-copy in-place)
 * - Auth window lifecycle (opened -> detected -> completed / awaiting_email / closed / timeout)
 * - OS Keychain permission degraded warning (`sessionKey = null` memory-only mode)
 * - Engine error state with redacted diagnostics export
 *
 * Strictly renders `null` and issues zero IPC calls in `embed-dsh` and `browser-cli`.
 */
export function StandaloneDesktopStatusBanner({
  surfaceOverride,
}: StandaloneDesktopStatusBannerProps) {
  const { surfaceInfo, loading } = useRuntimeSurface(surfaceOverride);
  const isStandalone = !loading && surfaceInfo?.surface === "standalone-desktop";
  const [snapshot, setSnapshot] = useState<DesktopRuntimeSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [coremailUrl, setCoremailUrl] = useState("");
  const [accountEmail, setAccountEmail] = useState("");
  const [loginWindowOpened, setLoginWindowOpened] = useState(false);
  const [authFlowStage, setAuthFlowStage] = useState<
    "idle" | "waiting" | "awaiting_email" | "starting"
  >("idle");
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const loginWindowOpenedRef = useRef(false);
  loginWindowOpenedRef.current = loginWindowOpened;

  useEffect(() => {
    if (!isStandalone || !surfaceInfo) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = () => {
      void fetchDesktopRuntimeStatus(surfaceInfo)
        .then((res) => {
          if (cancelled || !res) return;
          setSnapshot(res);
          const defaultUrl = res.bakedCoremailUrl || res.savedCoremailUrl;
          if (defaultUrl) {
            setCoremailUrl((prev) => prev || defaultUrl || "");
          }
          if (res.canonicalAccountEmail) {
            setAccountEmail((prev) => {
              if (prev) return prev;
              const email = res.canonicalAccountEmail || "";
              if (res.bakedEmailDomain && email.endsWith(`@${res.bakedEmailDomain}`)) {
                return email.slice(0, -(res.bakedEmailDomain.length + 1));
              }
              return email;
            });
          }
          if (
            (res.phase === "ready" || res.phase === "attached_to_existing")
            && res.webuiOrigin
            && typeof window !== "undefined"
            && window.location?.protocol === "tauri:"
          ) {
            window.location.replace(res.webuiOrigin);
            return;
          }
          if (res.phase === "initializing" || res.phase === "starting_sidecar") {
            timer = setTimeout(poll, 500);
          } else if (res.phase === "needs_login" && loginWindowOpenedRef.current) {
            timer = setTimeout(poll, 1000);
          }
        })
        .catch(() => {});
    };

    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [isStandalone, surfaceInfo]);

  useEffect(() => {
    if (!isStandalone || !surfaceInfo) return;
    return subscribeAuthWindowState((evt) => {
      if (evt.state === "opened") {
        setLoginWindowOpened(true);
        setAuthFlowStage("waiting");
        setFeedback("已打开系统原生登录窗口，完成登录后将自动关闭窗口并启动本地引擎。");
      } else if (evt.state === "detected") {
        setAuthFlowStage("starting");
        setBusy(true);
        setFeedback(evt.message || "已自动检测到登录成功，正在保存会话并启动本地引擎…");
      } else if (evt.state === "awaiting_email") {
        setAuthFlowStage("awaiting_email");
        setBusy(false);
        setFeedback(evt.message || "已检测到登录成功，请补充完整邮箱账号后点击启动。");
        setTimeout(() => emailInputRef.current?.focus(), 0);
      } else if (evt.state === "completed") {
        setLoginWindowOpened(false);
        setAuthFlowStage("idle");
        setBusy(false);
        if (evt.snapshot) {
          setSnapshot(evt.snapshot);
          if (
            evt.snapshot.webuiOrigin
            && typeof window !== "undefined"
            && window.location?.protocol === "tauri:"
          ) {
            window.location.replace(evt.snapshot.webuiOrigin);
          }
        }
      } else if (evt.state === "closed") {
        setLoginWindowOpened(false);
        setAuthFlowStage((prev) => (prev === "starting" ? prev : "idle"));
        setBusy(false);
        setFeedback((prev) =>
          prev && prev.includes("自动检测") ? prev : "登录窗口已关闭，如需继续请重新打开登录窗口。",
        );
      } else if (evt.state === "timeout") {
        setLoginWindowOpened(false);
        setAuthFlowStage("idle");
        setBusy(false);
        setFeedback(evt.message || "登录等待超时，请重新打开原生登录窗口重试。");
      } else if (evt.state === "error") {
        setAuthFlowStage("idle");
        setBusy(false);
        setFeedback(evt.message || "自动读取会话失败，可手动点击启动或导出诊断日志排查。");
      }
    }, surfaceInfo);
  }, [isStandalone, surfaceInfo]);

  if (!isStandalone || !snapshot) return null;

  const isTauriShellOrigin = typeof window !== "undefined" && window.location?.protocol === "tauri:";
  const isBooting = isTauriShellOrigin && (snapshot.phase === "initializing" || snapshot.phase === "starting_sidecar");
  const needsMigration = snapshot.phase === "needs_legacy_migration" && Boolean(snapshot.legacyService);
  const needsLogin = snapshot.phase === "needs_login";
  const hasError = snapshot.phase === "error";
  const showKeychainWarning = snapshot.keychainDegraded;
  const isReturningUser = Boolean(snapshot.canonicalAccountEmail);
  const bakedUrl = snapshot.bakedCoremailUrl?.trim() || "";
  const bakedDomain = snapshot.bakedEmailDomain?.trim().replace(/^@/, "") || "";
  const resolveFullEmail = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (trimmed.includes("@")) return trimmed;
    return bakedDomain ? `${trimmed}@${bakedDomain}` : trimmed;
  };
  const resolveTargetUrl = () => bakedUrl || coremailUrl.trim();
  if (!isBooting && !needsMigration && !needsLogin && !hasError && !showKeychainWarning) return null;

  const handleMigrationDecision = async (confirm: boolean) => {
    if (!surfaceInfo || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await confirmLegacyCliTakeover(confirm, surfaceInfo);
      if (res?.runtime) {
        setSnapshot(res.runtime);
      }
      setFeedback(confirm ? "已停止旧版后台服务并原地接管本地邮件数据。" : "已保留旧版后台服务，未做变更。");
    } catch {
      setFeedback("接管操作失败，请检查系统权限或重试。");
    } finally {
      setBusy(false);
    }
  };

  const handleOpenNativeLogin = async () => {
    if (!surfaceInfo || busy) return;
    const trimmedUrl = resolveTargetUrl();
    if (!trimmedUrl) {
      setFeedback("请先输入企业 Coremail 邮箱登录地址。");
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      await openCoremailLoginWebview(trimmedUrl, surfaceInfo, resolveFullEmail(accountEmail) || null);
      setLoginWindowOpened(true);
      setAuthFlowStage("waiting");
      setFeedback(
        accountEmail.trim()
          ? "已打开系统原生登录窗口，完成登录后将自动关闭并进入邮箱工作台。"
          : "已打开系统原生登录窗口，完成登录后将自动检测；如需手动确认请点击右侧按钮。",
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "无法打开原生登录窗口，请检查邮箱地址格式。");
    } finally {
      setBusy(false);
    }
  };

  const handleHarvestNativeLogin = async () => {
    if (!surfaceInfo || busy) return;
    const trimmedUrl = resolveTargetUrl();
    const trimmedEmail = resolveFullEmail(accountEmail);
    if (!trimmedUrl || !trimmedEmail) {
      setFeedback("请填写 Coremail 邮箱地址与完整邮箱账号。");
      emailInputRef.current?.focus();
      return;
    }
    setBusy(true);
    setAuthFlowStage("starting");
    setFeedback("正在读取原生会话并启动本地引擎…");
    try {
      const next = await harvestNativeLoginFromAuthWindow(
        {
          canonicalAccountEmail: trimmedEmail,
          expectedCoremailUrl: trimmedUrl,
          auth: null,
        },
        surfaceInfo,
      );
      if (next) {
        setSnapshot(next);
        setLoginWindowOpened(false);
        setAuthFlowStage("idle");
      }
    } catch (err) {
      setAuthFlowStage("waiting");
      setFeedback(err instanceof Error ? err.message : "读取原生会话失败，请确认已在登录窗口完成登录。");
    } finally {
      setBusy(false);
    }
  };

  const handleExportDiagnostics = async () => {
    if (!surfaceInfo || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const exportedPath = await exportDesktopDiagnostics(surfaceInfo);
      setFeedback(
        exportedPath
          ? `已导出脱敏诊断日志：${exportedPath}`
          : "导出诊断日志失败，请重试。",
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "导出诊断日志失败，请重试。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="zm-desktop-stack" data-testid="standalone-desktop-status-banner">
      {isBooting && (
        <div
          className="onboarding-callout zm-desktop-card zm-desktop-card--boot"
          data-testid="standalone-desktop-booting-banner"
        >
          <span className="zm-desktop-card-icon zm-desktop-card-icon--boot" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M12 3v3M12 18v3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M3 12h3M18 12h3" />
            </svg>
          </span>
          <div className="zm-desktop-card-body">
            <h4 className="onboarding-callout-title zm-desktop-card-title">正在启动 Zy-Mail 本地引擎…</h4>
            <p className="onboarding-callout-text zm-desktop-card-text">
              正在检查本地会话与数据目录，完成后将自动进入邮箱工作台。
            </p>
            <div className="zm-desktop-progress" role="progressbar" aria-label="启动进度">
              <div className="zm-desktop-progress-bar" />
            </div>
          </div>
        </div>
      )}

      {hasError && (
        <div
          className="onboarding-callout zm-desktop-card zm-desktop-card--error"
          data-testid="standalone-desktop-error-banner"
        >
          <span className="zm-desktop-card-icon zm-desktop-card-icon--error" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v5M12 16h.01" />
            </svg>
          </span>
          <div className="zm-desktop-card-body">
            <h4 className="onboarding-callout-title zm-desktop-card-title">本地邮件引擎异常停止</h4>
            <p className="onboarding-callout-text zm-desktop-card-text">
              {snapshot.lastError || "Sidecar 进程多次重启失败。您可以导出脱敏诊断日志以便排查。"}
            </p>
            <div className="zm-desktop-actions">
              <button
                type="button"
                className="onboarding-btn-primary zm-desktop-btn-primary"
                data-testid="standalone-export-diagnostics-btn"
                disabled={busy}
                onClick={() => void handleExportDiagnostics()}
              >
                导出脱敏诊断日志
              </button>
            </div>
            {feedback && (
              <p className="onboarding-callout-text zm-desktop-feedback" data-testid="standalone-error-feedback">
                {feedback}
              </p>
            )}
          </div>
        </div>
      )}

      {needsMigration && snapshot.legacyService && (
        <div
          className="onboarding-callout zm-desktop-card zm-desktop-card--migration"
          data-testid="legacy-cli-migration-banner"
        >
          <span className="zm-desktop-card-icon zm-desktop-card-icon--migration" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M7 7h10l-3-3M17 17H7l3 3" />
            </svg>
          </span>
          <div className="zm-desktop-card-body">
            <h4 className="onboarding-callout-title zm-desktop-card-title">检测到旧版 Zy-Mail 1.29.0 后台服务</h4>
            <p className="onboarding-callout-text zm-desktop-card-text">
              发现旧版服务（{snapshot.legacyService.descriptor}）。确认后将停止旧服务并<strong>原地零拷贝复用</strong>现有本地邮件目录（不复制、不删除数据）。
            </p>
            <div className="zm-desktop-actions">
              <button
                type="button"
                className="onboarding-btn-primary zm-desktop-btn-primary"
                data-testid="legacy-migration-confirm"
                disabled={busy}
                onClick={() => void handleMigrationDecision(true)}
              >
                停止旧服务并原地接管
              </button>
              <button
                type="button"
                className="onboarding-btn-secondary zm-desktop-btn-secondary"
                data-testid="legacy-migration-cancel"
                disabled={busy}
                onClick={() => void handleMigrationDecision(false)}
              >
                暂不接管
              </button>
            </div>
            {feedback && (
              <p className="onboarding-callout-text zm-desktop-feedback" data-testid="legacy-migration-feedback">
                {feedback}
              </p>
            )}
          </div>
        </div>
      )}

      {needsLogin && (
        <div
          className="onboarding-callout zm-desktop-card zm-desktop-card--login"
          data-testid="standalone-native-login-banner"
        >
          <span className="zm-desktop-card-icon zm-desktop-card-icon--login" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="4" y="11" width="16" height="10" rx="2.5" />
              <path d="M8 11V8a4 4 0 0 1 8 0v3" />
            </svg>
          </span>
          <div className="zm-desktop-card-body">
            <h4 className="onboarding-callout-title zm-desktop-card-title">
              {isReturningUser ? "会话已过期，重新登录 Coremail" : "使用系统原生窗口登录 Coremail 邮箱"}
            </h4>
            <p className="onboarding-callout-text zm-desktop-card-text">
              {isReturningUser
                ? "您的本地历史邮件已保留。完成重新登录后将自动关闭登录窗口并恢复工作台。"
                : "首次登录完成后将自动关闭窗口、保存会话并启动本地引擎，后续支持静默续期。"}
            </p>
            <div className="zm-desktop-steps" aria-label="登录步骤">
              <span
                className={`zm-desktop-step ${
                  loginWindowOpened || authFlowStage !== "idle"
                    ? "zm-desktop-step--done"
                    : "zm-desktop-step--active"
                }`}
              >
                <span className="zm-desktop-step-num">
                  {loginWindowOpened || authFlowStage !== "idle" ? "✓" : "1"}
                </span>
                打开窗口并登录
              </span>
              <span aria-hidden="true">→</span>
              <span
                className={`zm-desktop-step ${
                  authFlowStage === "starting"
                    ? "zm-desktop-step--done"
                    : loginWindowOpened
                      ? "zm-desktop-step--active"
                      : ""
                }`}
              >
                <span className="zm-desktop-step-num">
                  {authFlowStage === "starting" ? "✓" : "2"}
                </span>
                自动关窗并启动
              </span>
            </div>
            <div className="zm-desktop-fields">
              {!bakedUrl && (
                <input
                  type="url"
                  className="onboarding-input zm-desktop-input"
                  data-testid="native-login-url-input"
                  placeholder="Coremail 登录地址（含协议头）"
                  value={coremailUrl}
                  onChange={(e) => setCoremailUrl(e.target.value)}
                  disabled={busy}
                />
              )}
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  ref={emailInputRef}
                  type={bakedDomain ? "text" : "email"}
                  className="onboarding-input zm-desktop-input"
                  data-testid="native-login-email-input"
                  placeholder={bakedDomain ? "邮箱账号前缀" : "完整邮箱账号（如 user@example.com）"}
                  value={accountEmail}
                  onChange={(e) => setAccountEmail(e.target.value)}
                  disabled={busy}
                  style={{ flex: 1 }}
                />
                {bakedDomain && (
                  <span
                    className="zm-desktop-brand-badge"
                    data-testid="native-login-baked-domain"
                  >
                    @{bakedDomain}
                  </span>
                )}
              </div>
            </div>
            <div className="zm-desktop-actions">
              <button
                type="button"
                className="onboarding-btn-primary zm-desktop-btn-primary"
                data-testid="native-login-open-btn"
                disabled={busy}
                onClick={() => void handleOpenNativeLogin()}
              >
                {loginWindowOpened ? "聚焦登录窗口" : isReturningUser ? "重新打开登录窗口" : "打开 Coremail 登录窗口"}
              </button>
              <button
                type="button"
                className="onboarding-btn-secondary zm-desktop-btn-secondary"
                data-testid="native-login-harvest-btn"
                disabled={busy || !loginWindowOpened}
                onClick={() => void handleHarvestNativeLogin()}
              >
                {authFlowStage === "starting" ? "正在启动邮箱…" : "已完成登录，启动邮箱"}
              </button>
            </div>
            {feedback && (
              <p className="onboarding-callout-text zm-desktop-feedback" data-testid="native-login-feedback">
                {feedback}
              </p>
            )}
          </div>
        </div>
      )}

      {showKeychainWarning && (
        <div
          className="onboarding-callout zm-desktop-card zm-desktop-card--warn"
          data-testid="keychain-degraded-banner"
        >
          <span className="zm-desktop-card-icon zm-desktop-card-icon--warn" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 3l9 16H3l9-16z" />
              <path d="M12 9v4M12 16.5h.01" />
            </svg>
          </span>
          <div className="zm-desktop-card-body">
            <h4 className="onboarding-callout-title zm-desktop-card-title">系统钥匙串权限受限（仅内存会话模式）</h4>
            <p className="onboarding-callout-text zm-desktop-card-text">
              当前系统钥匙串拒绝了加密密钥访问，登录会话仅保存在内存中，重启应用后需重新登录。请在系统钥匙串授权 Zy-Mail 访问权限。
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
