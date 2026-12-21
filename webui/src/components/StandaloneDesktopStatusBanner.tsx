import React, { useEffect, useId, useRef, useState } from "react";
import {
  confirmLegacyCliTakeover,
  enterDesktopWebui,
  exportDesktopDiagnostics,
  fetchDesktopRuntimeStatus,
  harvestNativeLoginFromAuthWindow,
  isTauriShellOrigin,
  openCoremailLoginWebview,
  savePublicProductProfile,
  subscribeAuthWindowState,
  useRuntimeSurface,
  type DesktopRuntimeSnapshot,
  type RuntimeSurfaceInfo,
} from "../utils/hostSurface";
import {
  composeAccountEmail,
  localPartOfAccount,
  normalizeEmailSuffix,
  readBuildOrgMailDefaults,
  type OrgMailDefaults,
} from "../utils/orgMailDefaults";

export interface StandaloneDesktopStatusBannerProps {
  surfaceOverride?: RuntimeSurfaceInfo | null;
  /**
   * Fixed server address and @suffix compiled into the build from GitHub
   * Actions variables. Undefined reads the build-time constants; null forces
   * the public two-field onboarding flow (used by tests).
   */
  orgMailDefaults?: OrgMailDefaults | null;
}

/**
 * Displays standalone-desktop-only runtime banners:
 * - Decision D5: Legacy 1.29.0 CLI LaunchAgent / Scheduled Task takeover confirmation (zero-copy in-place).
 * - Decision D3 (Scheme B): Native OS WebView Coremail login trigger + HttpOnly cookie harvest.
 * - OS Keychain permission degraded warning (`sessionKey = null` memory-only mode).
 *
 * Strictly renders `null` and issues zero IPC calls in `browser-cli`.
 */
export function StandaloneDesktopStatusBanner({
  surfaceOverride,
  orgMailDefaults,
}: StandaloneDesktopStatusBannerProps) {
  const { surfaceInfo, loading } = useRuntimeSurface(surfaceOverride);
  const isStandalone = !loading && surfaceInfo?.surface === "standalone-desktop";
  const builtinMailDefaults = orgMailDefaults === undefined ? readBuildOrgMailDefaults() : orgMailDefaults;
  const builtinEmailSuffix = builtinMailDefaults ? normalizeEmailSuffix(builtinMailDefaults.emailSuffix) : "";
  const builtinWebmailUrl = builtinMailDefaults?.webmailUrl?.trim() ?? "";
  const usesBuiltinMailDefaults = Boolean(builtinWebmailUrl && builtinEmailSuffix);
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
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const hasAutoFocusedRef = useRef(false);
  const loginWindowOpenedRef = useRef(false);
  loginWindowOpenedRef.current = loginWindowOpened;
  const urlFieldId = useId();
  const emailFieldId = useId();

  useEffect(() => {
    if (!isStandalone || !surfaceInfo) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let enteringWebui = false;

    const poll = () => {
      void fetchDesktopRuntimeStatus(surfaceInfo)
        .then((res) => {
          if (cancelled || !res) return;
          setSnapshot(res);
          if (res.savedCoremailUrl) {
            setCoremailUrl((prev) => prev || res.savedCoremailUrl || "");
          }
          if (res.canonicalAccountEmail) {
            setAccountEmail((prev) => prev || res.canonicalAccountEmail || "");
          }
          if (
            (res.phase === "ready" || res.phase === "attached_to_existing")
            && res.webuiOrigin
            && isTauriShellOrigin()
          ) {
            // The raw sidecar origin rejects requests without the ephemeral
            // local API token. Ask the native shell to navigate through the
            // bootstrap entry, which exchanges it for an HttpOnly cookie.
            if (!enteringWebui) {
              enteringWebui = true;
              void enterDesktopWebui(surfaceInfo)
                .then((entered) => {
                  if (cancelled || entered) return;
                  enteringWebui = false;
                  timer = setTimeout(poll, 500);
                })
                .catch(() => {
                  if (cancelled) return;
                  enteringWebui = false;
                  timer = setTimeout(poll, 500);
                });
            }
            return;
          }
          if (res.phase === "initializing" || res.phase === "starting_sidecar") {
            timer = setTimeout(poll, 500);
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
        setFeedback("已打开系统原生登录窗口，完成登录后会自动关闭并启动本地引擎。");
      } else if (evt.state === "detected") {
        setAuthFlowStage("starting");
        setBusy(true);
        setFeedback(evt.message || "已检测到登录成功，正在保存会话并启动本地引擎…");
      } else if (evt.state === "awaiting_email") {
        setAuthFlowStage("awaiting_email");
        setBusy(false);
        setFeedback(evt.message || "已检测到登录成功，请补充完整邮箱账号后点击“已完成登录，启动邮箱”。");
        setTimeout(() => emailInputRef.current?.focus(), 0);
      } else if (evt.state === "completed") {
        setLoginWindowOpened(false);
        setAuthFlowStage("idle");
        setBusy(false);
        if (evt.snapshot) setSnapshot(evt.snapshot);
      } else if (evt.state === "closed") {
        setLoginWindowOpened(false);
        setAuthFlowStage((prev) => (prev === "starting" ? prev : "idle"));
        setBusy(false);
        setFeedback((prev) =>
          prev && prev.includes("自动检测")
            ? prev
            : "登录窗口已关闭，如需继续请重新打开登录窗口。",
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

  useEffect(() => {
    if (snapshot?.phase !== "needs_login" || hasAutoFocusedRef.current) return;
    hasAutoFocusedRef.current = true;
    const hasEmail = Boolean(snapshot.canonicalAccountEmail || accountEmail.trim());
    if (hasEmail) return;
    const timer = setTimeout(() => {
      if (!usesBuiltinMailDefaults && !coremailUrl.trim()) {
        urlInputRef.current?.focus();
      } else {
        emailInputRef.current?.focus();
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [snapshot?.phase, snapshot?.canonicalAccountEmail, accountEmail, usesBuiltinMailDefaults, coremailUrl]);

  if (!isStandalone || !snapshot) return null;

  const tauriShellOrigin = isTauriShellOrigin();
  const isBooting = tauriShellOrigin && (snapshot.phase === "initializing" || snapshot.phase === "starting_sidecar");
  const needsMigration =
    snapshot.phase === "needs_legacy_migration" && Boolean(snapshot.legacyService || snapshot.legacyTakeover);
  const needsMigrationRetry = snapshot.phase === "legacy_takeover_failed";
  const needsLogin = snapshot.phase === "needs_login";
  const hasError = snapshot.phase === "error";
  const showKeychainWarning = snapshot.keychainDegraded;
  const isReturningUser = Boolean(snapshot.canonicalAccountEmail || snapshot.savedCoremailUrl);
  if (!isBooting && !needsMigration && !needsMigrationRetry && !needsLogin && !hasError && !showKeychainWarning) return null;

  const handleMigrationDecision = async (confirm: boolean) => {
    if (!surfaceInfo || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await confirmLegacyCliTakeover(confirm, surfaceInfo);
      if (res?.runtime) {
        setSnapshot(res.runtime);
      }
      const nextPhase = res?.runtime?.phase;
      if (confirm && nextPhase === "legacy_takeover_failed") {
        setFeedback("接管未完成：旧服务不会被自动重启。请重试接管或导出脱敏诊断日志。");
      } else if (confirm && nextPhase === "error") {
        setFeedback("接管操作失败，请检查系统权限或重试。");
      } else if (confirm) {
        setFeedback("已停止旧版后台服务并原地接管本地邮件数据。首次启动需重新登录一次。");
      } else {
        setFeedback("已保留旧版后台服务，未做变更。");
      }
    } catch {
      setFeedback("接管操作失败，请检查系统权限或重试。");
    } finally {
      setBusy(false);
    }
  };

  // With built-in org defaults the Webmail URL and @suffix are never taken from
  // user input: the URL is fixed and the account is always local@builtinSuffix.
  const effectiveCoremailUrl = usesBuiltinMailDefaults ? builtinWebmailUrl : coremailUrl.trim();
  const effectiveAccountEmail = usesBuiltinMailDefaults
    ? composeAccountEmail(accountEmail, builtinEmailSuffix)
    : accountEmail.trim();
  const accountEmailFieldValue = usesBuiltinMailDefaults
    ? localPartOfAccount(accountEmail, builtinEmailSuffix)
    : accountEmail;

  const persistPublicProfile = async (url: string, email: string) => {
    const saved = await savePublicProductProfile(url, email, surfaceInfo);
    if (!saved || typeof saved.status !== "string") {
      throw new Error("无法写入本机邮箱配置，请检查数据目录权限后重试。");
    }
    return saved;
  };

  const handleOpenNativeLogin = async () => {
    if (!surfaceInfo || busy) return;
    const trimmedUrl = effectiveCoremailUrl;
    const trimmedEmail = effectiveAccountEmail;
    if (!trimmedUrl) {
      setFeedback("请先输入企业 Coremail 邮箱登录地址。");
      return;
    }
    if (!trimmedEmail) {
      setFeedback(
        usesBuiltinMailDefaults
          ? `请填写邮箱账号（@${builtinEmailSuffix} 已内置）。`
          : "请填写完整邮箱账号（如 user@example.com）。",
      );
      emailInputRef.current?.focus();
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      // First install: write the public-default product profile atomically so
      // session import never fails with PROFILE_UNAVAILABLE.
      await persistPublicProfile(trimmedUrl, trimmedEmail);
      await openCoremailLoginWebview(trimmedUrl, surfaceInfo, trimmedEmail);
      setLoginWindowOpened(true);
      setAuthFlowStage("waiting");
      setFeedback("已保存本机邮箱配置并打开系统原生登录窗口，完成登录后会自动关闭并进入邮箱工作台。");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err ?? "");
      setFeedback(detail ? `无法打开原生登录窗口：${detail}` : "无法打开原生登录窗口，请检查邮箱地址格式。");
    } finally {
      setBusy(false);
    }
  };

  const handleHarvestNativeLogin = async () => {
    if (!surfaceInfo || busy) return;
    const trimmedUrl = effectiveCoremailUrl;
    const trimmedEmail = effectiveAccountEmail;
    if (!trimmedUrl || !trimmedEmail) {
      setFeedback(
        usesBuiltinMailDefaults
          ? `请填写邮箱账号（@${builtinEmailSuffix} 已内置）。`
          : "请填写 Coremail 邮箱地址与完整邮箱账号。",
      );
      emailInputRef.current?.focus();
      return;
    }
    setBusy(true);
    setAuthFlowStage("starting");
    setFeedback("正在保存本机邮箱配置并读取原生会话…");
    try {
      await persistPublicProfile(trimmedUrl, trimmedEmail);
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
          className="zm-desktop-card zm-desktop-card--boot"
          data-testid="standalone-desktop-booting-banner"
        >
          <div className="zm-desktop-card-header">
            <span className="zm-desktop-card-icon zm-desktop-card-icon--boot" aria-hidden="true">
              <svg className="zm-desktop-spin" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a9 9 0 1 1-6.219-8.56" />
              </svg>
            </span>
            <div className="zm-desktop-card-heading">
              <h4 className="zm-desktop-card-title">正在启动 Zy-Mail 本地引擎…</h4>
              <p className="zm-desktop-card-text">
                正在检查本地会话与数据目录，完成后将自动进入邮箱工作台。
              </p>
            </div>
          </div>
          <div className="zm-desktop-progress" role="progressbar" aria-label="启动进度">
            <div className="zm-desktop-progress-bar" />
          </div>
        </div>
      )}

      {hasError && (
        <div
          className="zm-desktop-card zm-desktop-card--error"
          data-testid="standalone-desktop-error-banner"
        >
          <div className="zm-desktop-card-header">
            <span className="zm-desktop-card-icon zm-desktop-card-icon--error" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 8v4.5M12 16h.01" />
              </svg>
            </span>
            <div className="zm-desktop-card-heading">
              <h4 className="zm-desktop-card-title">本地邮件引擎异常停止</h4>
              <p className="zm-desktop-card-text">
                {snapshot.lastError || "Sidecar 进程多次重启失败。您可以导出脱敏诊断日志以便排查。"}
              </p>
            </div>
          </div>
          <div className="zm-desktop-actions">
            <button
              type="button"
              className="zm-desktop-btn-primary"
              data-testid="standalone-export-diagnostics-btn"
              disabled={busy}
              onClick={() => void handleExportDiagnostics()}
            >
              导出脱敏诊断日志
            </button>
          </div>
          {feedback && (
            <p className="zm-desktop-feedback" data-testid="standalone-error-feedback">
              {feedback}
            </p>
          )}
        </div>
      )}

      {(needsMigration || needsMigrationRetry) && (
        <div
          className="zm-desktop-card zm-desktop-card--migration"
          data-testid="legacy-cli-migration-banner"
        >
          <div className="zm-desktop-card-header">
            <span className="zm-desktop-card-icon zm-desktop-card-icon--migration" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 8h13" />
                <path d="m14.5 4.5 3.5 3.5-3.5 3.5" />
                <path d="M19 16H6" />
                <path d="m9.5 12.5-3.5 3.5 3.5 3.5" />
              </svg>
            </span>
            <div className="zm-desktop-card-heading">
              <h4 className="zm-desktop-card-title" data-testid="legacy-migration-title">
                {needsMigrationRetry ? "旧版服务接管未完成" : "检测到旧版 Zy-Mail 1.29.0 后台服务"}
              </h4>
              {needsMigrationRetry && snapshot.lastError ? (
                <p className="zm-desktop-card-text" data-testid="legacy-migration-error">
                  上次接管未完成：{snapshot.lastError}。旧服务不会被自动重启；请重试接管或导出脱敏诊断日志。
                </p>
              ) : snapshot.legacyService ? (
                <p className="zm-desktop-card-text">
                  发现旧版服务（{snapshot.legacyService.descriptor}）。确认后将停止并移除旧服务，
                  <strong>原地零拷贝复用</strong>现有本地邮件目录（不复制、不删除数据）。
                </p>
              ) : null}
            </div>
          </div>

          <div className="zm-desktop-detail-group">
            {snapshot.legacyTakeover && (
              <p className="zm-desktop-detail-row" data-testid="legacy-takeover-details">
                数据目录：{snapshot.legacyTakeover.dataRoot}
                {snapshot.legacyTakeover.legacyDataRoot ? `；旧数据将一次性迁移：${snapshot.legacyTakeover.legacyDataRoot}` : ""}
                {snapshot.legacyTakeover.counts
                  ? `；现有数据：邮件 ${snapshot.legacyTakeover.counts.emails} 条、附件 ${snapshot.legacyTakeover.counts.attachments} 条、游标 ${snapshot.legacyTakeover.counts.pipelineCursors} 条`
                  : ""}
              </p>
            )}
            <p className="zm-desktop-detail-row" data-testid="legacy-relogin-notice">
              <strong>首次启动需重新登录一次。</strong>确认后旧版明文 api-session.json 会被安全删除（不导入、不复制、不落盘），新会话只经系统原生登录窗口写入。取消确认不会做任何改动。
            </p>
          </div>

          <div className="zm-desktop-actions">
            <button
              type="button"
              className="zm-desktop-btn-primary"
              data-testid="legacy-migration-confirm"
              disabled={busy}
              onClick={() => void handleMigrationDecision(true)}
            >
              {needsMigrationRetry ? "重试接管" : "停止旧服务并原地接管"}
            </button>
            {needsMigration && (
              <button
                type="button"
                className="zm-desktop-btn-secondary"
                data-testid="legacy-migration-cancel"
                disabled={busy}
                onClick={() => void handleMigrationDecision(false)}
              >
                暂不接管
              </button>
            )}
            <button
              type="button"
              className="zm-desktop-btn-secondary"
              data-testid="legacy-migration-export-diagnostics"
              disabled={busy}
              onClick={() => void handleExportDiagnostics()}
            >
              导出脱敏诊断日志
            </button>
          </div>
          {feedback && (
            <p className="zm-desktop-feedback" data-testid="legacy-migration-feedback">
              {feedback}
            </p>
          )}
        </div>
      )}

      {needsLogin && (
        <div
          className="zm-desktop-card zm-desktop-card--login"
          data-testid="standalone-native-login-banner"
        >
          <div className="zm-desktop-card-header">
            <span className="zm-desktop-card-icon zm-desktop-card-icon--login" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <rect x="4" y="11" width="16" height="10" rx="2.5" />
                <path d="M8 11V8a4 4 0 0 1 8 0v3" />
              </svg>
            </span>
            <div className="zm-desktop-card-heading">
              <h4 className="zm-desktop-card-title">
                {isReturningUser ? "会话已过期，重新登录 Coremail" : "使用系统原生窗口登录 Coremail 邮箱"}
              </h4>
              <p className="zm-desktop-card-text">
                {isReturningUser
                  ? "您的本地历史邮件已保留。完成重新登录后将自动关闭登录窗口并恢复工作台。"
                  : "独立桌面版不依赖外部浏览器。首次使用会先在本机保存公开默认邮箱配置（仅 Webmail 地址与账号校验，不含组织策略），随后打开登录窗口。"}
              </p>
            </div>
          </div>

          <div className="zm-desktop-steps" aria-label="登录步骤">
            <span className={`zm-desktop-step ${loginWindowOpened || authFlowStage !== "idle" ? "zm-desktop-step--done" : "zm-desktop-step--active"}`}>
              <span className="zm-desktop-step-num">{loginWindowOpened || authFlowStage !== "idle" ? "✓" : "1"}</span>
              打开窗口并登录
            </span>
            <span className="zm-desktop-step-arrow" aria-hidden="true">→</span>
            <span className={`zm-desktop-step ${authFlowStage === "starting" ? "zm-desktop-step--done" : loginWindowOpened ? "zm-desktop-step--waiting" : ""}`}>
              <span className="zm-desktop-step-num">
                {authFlowStage === "starting" ? (
                  "✓"
                ) : loginWindowOpened && authFlowStage === "waiting" ? (
                  <svg className="zm-desktop-spin" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" aria-hidden="true">
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                ) : (
                  "2"
                )}
              </span>
              {loginWindowOpened && authFlowStage === "waiting" ? "自动检测中…" : "自动关窗并启动"}
            </span>
          </div>

          {!isReturningUser && (
            <p className="zm-desktop-hint" data-testid="native-login-onboarding-hint">
              {usesBuiltinMailDefaults
                ? `已内置企业邮箱服务器地址与 @${builtinEmailSuffix} 邮箱后缀，只需填写邮箱账号即可进入 Coremail 登录流程。`
                : "填写 Webmail 登录地址与完整邮箱账号后，将自动写入本机 product-profile.json，再进入 Coremail 登录流程。"}
            </p>
          )}

          {usesBuiltinMailDefaults && (
            <div className="zm-desktop-builtin" data-testid="native-login-builtin-defaults">
              <span>邮件服务器：{builtinWebmailUrl}</span>
              <span>邮箱后缀：@{builtinEmailSuffix}</span>
            </div>
          )}

          <form
            className="zm-desktop-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleOpenNativeLogin();
            }}
          >
            <div className="zm-desktop-fields">
              {!usesBuiltinMailDefaults && (
                <div className="zm-desktop-field">
                  <label htmlFor={urlFieldId} className="zm-desktop-field-label">
                    邮件服务器地址
                  </label>
                  <input
                    ref={urlInputRef}
                    id={urlFieldId}
                    type="url"
                    className="zm-desktop-input"
                    data-testid="native-login-url-input"
                    placeholder="Coremail 登录地址（含协议头）"
                    value={coremailUrl}
                    onChange={(e) => setCoremailUrl(e.target.value)}
                    disabled={busy}
                    autoComplete="url"
                  />
                </div>
              )}
              <div className="zm-desktop-field">
                <label htmlFor={emailFieldId} className="zm-desktop-field-label">
                  邮箱账号
                </label>
                {usesBuiltinMailDefaults ? (
                  <div className="zm-desktop-email-suffix-group">
                    <input
                      ref={emailInputRef}
                      id={emailFieldId}
                      type="text"
                      className="zm-desktop-input"
                      data-testid="native-login-email-input"
                      placeholder="邮箱账号（不含 @）"
                      aria-label={`邮箱账号（@${builtinEmailSuffix}）`}
                      value={accountEmailFieldValue}
                      onChange={(e) => setAccountEmail(e.target.value)}
                      disabled={busy}
                      autoComplete="username"
                    />
                    <span className="zm-desktop-email-suffix" data-testid="native-login-email-suffix">
                      @{builtinEmailSuffix}
                    </span>
                  </div>
                ) : (
                  <input
                    ref={emailInputRef}
                    id={emailFieldId}
                    type="email"
                    className="zm-desktop-input"
                    data-testid="native-login-email-input"
                    placeholder="完整邮箱账号（如 user@example.com）"
                    value={accountEmail}
                    onChange={(e) => setAccountEmail(e.target.value)}
                    disabled={busy}
                    autoComplete="email"
                  />
                )}
              </div>
            </div>

            <div className="zm-desktop-actions">
              <button
                type="submit"
                className="zm-desktop-btn-primary"
                data-testid="native-login-open-btn"
                disabled={busy}
              >
                {loginWindowOpened ? "聚焦登录窗口" : isReturningUser ? "重新打开登录窗口" : "打开 Coremail 登录窗口"}
              </button>
              <button
                type="button"
                className="zm-desktop-btn-secondary"
                data-testid="native-login-harvest-btn"
                disabled={busy || !loginWindowOpened}
                onClick={() => void handleHarvestNativeLogin()}
              >
                {authFlowStage === "starting" ? "正在启动邮箱…" : "已完成登录，启动邮箱"}
              </button>
            </div>
          </form>

          {feedback && (
            <p className="zm-desktop-feedback" data-testid="native-login-feedback">
              {feedback}
            </p>
          )}
        </div>
      )}

      {showKeychainWarning && (
        <div
          className="zm-desktop-card zm-desktop-card--warn"
          data-testid="keychain-degraded-banner"
        >
          <div className="zm-desktop-card-header">
            <span className="zm-desktop-card-icon zm-desktop-card-icon--warn" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3l9 16H3l9-16z" />
                <path d="M12 9v4M12 16.5h.01" />
              </svg>
            </span>
            <div className="zm-desktop-card-heading">
              <h4 className="zm-desktop-card-title">系统钥匙串权限受限（仅内存会话模式）</h4>
              <p className="zm-desktop-card-text">
                当前系统钥匙串拒绝了加密密钥访问，登录会话仅保存在内存中，重启应用后需重新登录。请在系统钥匙串授权 Zy-Mail 访问权限。
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}