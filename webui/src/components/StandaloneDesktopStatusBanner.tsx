import React, { useEffect, useId, useRef, useState } from "react";
import {
  confirmLegacyCliTakeover,
  enterDesktopWebui,
  exportDesktopDiagnostics,
  fetchDesktopIntegrationStatus,
  fetchDesktopRuntimeStatus,
  harvestNativeLoginFromAuthWindow,
  isTauriShellOrigin,
  openCoremailLoginWebview,
  retryDesktopIntegration,
  savePublicProductProfile,
  subscribeAuthWindowState,
  useRuntimeSurface,
  type DesktopIntegrationStatus,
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
import { BRAND_DISPLAY_NAME } from "../brand";

export interface StandaloneDesktopStatusBannerProps {
  surfaceOverride?: RuntimeSurfaceInfo | null;
  /**
   * Fixed server address and @suffix compiled into the build from GitHub
   * Actions variables. Undefined reads the build-time constants; null forces
   * the public two-field onboarding flow (used by tests).
   */
  orgMailDefaults?: OrgMailDefaults | null;
  onActiveChange?: (active: boolean) => void;
}

const INTEGRATION_MESSAGES: Record<string, string> = {
  CLI_WRAPPER_CONFLICT: `发现不是 ${BRAND_DISPLAY_NAME} App 管理的 zy-mail 命令。原文件已保留，未覆盖；请移走或重命名后重新检查。`,
  CLI_WRAPPER_CORRUPT: "zy-mail 命令的管理记录损坏，已停止改写。请导出脱敏诊断后处理旧记录。",
  CLI_WRAPPER_WRITE_FAILED: "无法写入 zy-mail 命令，请检查用户主目录权限。",
  CLI_WRAPPER_PATH_UPDATE_FAILED: "zy-mail 命令已写入，但无法更新 PATH；请检查 shell 配置权限。",
  CLI_WRAPPER_NOT_INSTALLED: "未能安装 App 自带的 zy-mail 命令。",
  DSH_PROFILE_BUSY: "DSH 正在使用或锁定了一个 profile。已跳过写入；关闭 DSH 或稍后重新检查即可。",
  DSH_PLUGIN_MANAGER_BUSY: "DSH 正在执行插件操作。已跳过写入；完成或关闭 DSH 后重新检查。",
  DSH_PROFILE_INVALID: "某个 DSH profile 的 package.json 无效，已保留原文件。",
  DSH_PATCH_UNSUPPORTED: "某个 DSH profile 的 cordis.patch.yml 格式无法安全更新，已保留原文件。",
  DSH_PLUGIN_VERIFY_FAILED: "dsh-mail 写入后未通过校验，已回滚本次改动。",
  SIDECAR_VERSION_MISMATCH: `App、产品包与 dsh-mail 版本不一致。请重新安装完整的 ${BRAND_DISPLAY_NAME} App。`,
  SIDECAR_ASSETS_UNAVAILABLE: `App 内嵌组件不完整。请重新安装完整的 ${BRAND_DISPLAY_NAME} App。`,
  DESKTOP_INTEGRATION_ROOT_MISSING: `App 内嵌组件目录不完整。请重新安装完整的 ${BRAND_DISPLAY_NAME} App。`,
  DESKTOP_INTEGRATION_TIMEOUT: "本次本机接入检查超时。可稍后重新检查。",
};

function integrationIssueMessage(code?: string | null, detail?: string | null): string {
  if (code && INTEGRATION_MESSAGES[code]) return INTEGRATION_MESSAGES[code];
  const concise = detail?.trim();
  return concise || "该组件尚未就绪。";
}

function integrationStatusLabel(status: string): string {
  if (status === "ready") return "已就绪";
  if (status === "installed") return "已同步";
  if (status === "unchanged") return "已是最新";
  if (status === "skipped") return "未检测到适用环境";
  if (status === "deferred") return "待宿主空闲后继续";
  if (status === "attention") return "需要处理";
  return "未完成";
}

/**
 * Displays standalone-desktop-only runtime banners:
 * - Decision D5: Legacy 1.29.0 CLI LaunchAgent / Scheduled Task takeover confirmation (zero-copy in-place).
 * - Decision D3 (Scheme B): Native OS WebView Coremail login trigger + HttpOnly cookie harvest.
 * - OS Keychain permission degraded warning (owner-only local KEK fallback; session still persists).
 *
 * Strictly renders `null` and issues zero IPC calls in `browser-cli`.
 */
export function StandaloneDesktopStatusBanner({
  surfaceOverride,
  orgMailDefaults,
  onActiveChange,
}: StandaloneDesktopStatusBannerProps) {
  const { surfaceInfo, loading } = useRuntimeSurface(surfaceOverride);
  const isStandalone = !loading && surfaceInfo?.surface === "standalone-desktop";
  const builtinMailDefaults = orgMailDefaults === undefined ? readBuildOrgMailDefaults() : orgMailDefaults;
  const builtinEmailSuffix = builtinMailDefaults ? normalizeEmailSuffix(builtinMailDefaults.emailSuffix) : "";
  const builtinWebmailUrl = builtinMailDefaults?.webmailUrl?.trim() ?? "";
  const usesBuiltinMailDefaults = Boolean(builtinWebmailUrl && builtinEmailSuffix);
  const [snapshot, setSnapshot] = useState<DesktopRuntimeSnapshot | null>(null);
  const [integrationStatus, setIntegrationStatus] = useState<DesktopIntegrationStatus | null>(null);
  const [integrationBusy, setIntegrationBusy] = useState(false);
  const [integrationFeedback, setIntegrationFeedback] = useState<string | null>(null);
  const [integrationReadyNotice, setIntegrationReadyNotice] = useState(false);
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
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const poll = () => {
      attempts += 1;
      void fetchDesktopIntegrationStatus(surfaceInfo)
        .then((result) => {
          if (cancelled) return;
          if (result) {
            setIntegrationStatus(result);
            return;
          }
          if (attempts < 90) timer = setTimeout(poll, 1000);
        })
        .catch(() => {
          if (!cancelled && attempts < 90) timer = setTimeout(poll, 1000);
        });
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

  const tauriShellOrigin = isTauriShellOrigin();
  const isBooting = Boolean(snapshot && tauriShellOrigin && (snapshot.phase === "initializing" || snapshot.phase === "starting_sidecar"));
  const needsMigration = Boolean(
    snapshot && snapshot.phase === "needs_legacy_migration" && (snapshot.legacyService || snapshot.legacyTakeover),
  );
  const needsMigrationRetry = snapshot?.phase === "legacy_takeover_failed";
  const needsLogin = snapshot?.phase === "needs_login";
  const hasError = snapshot?.phase === "error";
  const showKeychainWarning = Boolean(snapshot?.keychainDegraded);
  const isReturningUser = Boolean(snapshot?.canonicalAccountEmail || snapshot?.savedCoremailUrl);
  const showIntegrationIssue = Boolean(integrationStatus && integrationStatus.status !== "ready");
  const showIntegrationNotice = integrationReadyNotice;
  type DesktopBannerKind =
    | "booting"
    | "error"
    | "migration"
    | "login"
    | "integration_issue"
    | "integration_ready"
    | "keychain";
  const activeSlots: Array<{ kind: DesktopBannerKind; label: string }> = [];
  if (isBooting) activeSlots.push({ kind: "booting", label: "本地引擎启动中" });
  if (hasError) activeSlots.push({ kind: "error", label: "本地邮件引擎异常" });
  if (needsMigration || needsMigrationRetry) activeSlots.push({ kind: "migration", label: "旧版服务接管" });
  if (needsLogin) activeSlots.push({ kind: "login", label: "Coremail 登录" });
  if (showIntegrationIssue && integrationStatus) activeSlots.push({ kind: "integration_issue", label: "本机 AI 接入处理" });
  if (showIntegrationNotice && !showIntegrationIssue) activeSlots.push({ kind: "integration_ready", label: "本机 AI 接入已同步" });
  if (showKeychainWarning) activeSlots.push({ kind: "keychain", label: "系统钥匙串权限受限" });
  const activeSlot = activeSlots[0]?.kind ?? null;
  const queuedSlots = activeSlots.slice(1);
  const queueBadge = queuedSlots.length > 0 ? (
    <span
      className="zm-desktop-queue-badge"
      data-testid="desktop-banner-queue-badge"
      title={`队列中还有：${queuedSlots.map((slot) => slot.label).join("、")}`}
    >
      +{queuedSlots.length}
    </span>
  ) : null;
  const hasVisibleBanner = Boolean(isStandalone && snapshot && activeSlot !== null);

  useEffect(() => {
    onActiveChange?.(hasVisibleBanner);
  }, [hasVisibleBanner, onActiveChange]);

  if (!hasVisibleBanner || !snapshot) return null;

  const integrationRows = integrationStatus ? [
    {
      key: "cli",
      label: "zy-mail CLI",
      status: integrationStatus.cli.status,
      code: integrationStatus.cli.code,
      detail: integrationStatus.cli.detail,
      ok: integrationStatus.cli.status === "ready",
    },
    {
      key: "skills",
      label: "宿主 Skills",
      status: integrationStatus.skills.status,
      code: integrationStatus.skills.code,
      detail: integrationStatus.skills.detail,
      ok: ["installed", "unchanged", "skipped"].includes(integrationStatus.skills.status),
    },
    {
      key: "dsh",
      label: "dsh-mail 插件",
      status: integrationStatus.dshPlugin.status,
      code: integrationStatus.dshPlugin.code,
      detail: integrationStatus.dshPlugin.detail,
      ok: ["installed", "unchanged", "skipped", "deferred"].includes(integrationStatus.dshPlugin.status),
    },
  ] : [];
  const integrationIssues = integrationRows.filter((row) => !row.ok);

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

  const handleRetryIntegration = async () => {
    if (!surfaceInfo || integrationBusy) return;
    setIntegrationBusy(true);
    setIntegrationFeedback(null);
    try {
      const result = await retryDesktopIntegration(surfaceInfo);
      if (!result) {
        setIntegrationFeedback("暂时无法读取本机接入状态，请稍后重试。");
        return;
      }
      setIntegrationStatus(result);
      if (result.status === "ready") {
        setIntegrationReadyNotice(true);
        setIntegrationFeedback(
          result.dshPlugin.profiles.length > 0
            ? "已重新同步。已打开的 DSH / Agent 需完整重启后加载新版本。"
            : "已重新同步。",
        );
      } else {
        setIntegrationReadyNotice(false);
        setIntegrationFeedback("检查完成，仍有项目需要处理；详情已更新。");
      }
    } catch {
      setIntegrationFeedback("重新检查失败，请稍后重试或导出脱敏诊断日志。");
    } finally {
      setIntegrationBusy(false);
    }
  };

  const handleExportIntegrationDiagnostics = async () => {
    if (!surfaceInfo || integrationBusy) return;
    setIntegrationBusy(true);
    setIntegrationFeedback(null);
    try {
      const exportedPath = await exportDesktopDiagnostics(surfaceInfo);
      setIntegrationFeedback(
        exportedPath
          ? `已导出脱敏诊断日志：${exportedPath}`
          : "导出诊断日志失败，请重试。",
      );
    } catch (err) {
      setIntegrationFeedback(err instanceof Error ? err.message : "导出诊断日志失败，请重试。");
    } finally {
      setIntegrationBusy(false);
    }
  };

  return (
    <div className="zm-desktop-stack" data-testid="standalone-desktop-status-banner">
      {activeSlot === "booting" && (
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
              <h4 className="zm-desktop-card-title">正在启动 {BRAND_DISPLAY_NAME} 本地引擎…</h4>
              <p className="zm-desktop-card-text">
                正在检查本地会话与数据目录，完成后将自动进入邮箱工作台。
              </p>
            </div>
            {queueBadge}
          </div>
          <div className="zm-desktop-progress" role="progressbar" aria-label="启动进度">
            <div className="zm-desktop-progress-bar" />
          </div>
        </div>
      )}

      {activeSlot === "error" && (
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
            {queueBadge}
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

      {activeSlot === "migration" && (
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
                {needsMigrationRetry ? "旧版服务接管未完成" : `检测到旧版 ${BRAND_DISPLAY_NAME} 1.29.0 后台服务`}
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
            {queueBadge}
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

      {activeSlot === "login" && (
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
                  ? "您的本地历史邮件已保留，仍可只读浏览。完成重新登录后将自动关闭登录窗口并恢复同步。"
                  : "独立桌面版不依赖外部浏览器。首次使用会先在本机保存公开默认邮箱配置（仅 Webmail 地址与账号校验，不含组织策略），随后打开登录窗口。"}
              </p>
            </div>
            {queueBadge}
          </div>

          <div className="zm-desktop-steps" aria-label="登录步骤">
            <span className={`zm-desktop-step ${loginWindowOpened || authFlowStage !== "idle" ? "zm-desktop-step--done" : "zm-desktop-step--active"}`}>
              <span className="zm-desktop-step-num">{loginWindowOpened || authFlowStage !== "idle" ? "✓" : "1"}</span>
              邮箱配置
            </span>
            <span className="zm-desktop-step-arrow" aria-hidden="true">→</span>
            <span className={`zm-desktop-step ${authFlowStage === "starting" || snapshot.phase === "ready" ? "zm-desktop-step--done" : loginWindowOpened ? "zm-desktop-step--waiting" : ""}`}>
              <span className="zm-desktop-step-num">
                {authFlowStage === "starting" || snapshot.phase === "ready" ? (
                  "✓"
                ) : loginWindowOpened && authFlowStage === "waiting" ? (
                  <svg className="zm-desktop-spin" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" aria-hidden="true">
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                ) : (
                  "2"
                )}
              </span>
              {loginWindowOpened && authFlowStage === "waiting" ? "自动检测中…" : "原生窗口登录"}
            </span>
            <span className="zm-desktop-step-arrow" aria-hidden="true">→</span>
            <span className={`zm-desktop-step ${snapshot.phase === "ready" ? "zm-desktop-step--done" : authFlowStage === "starting" ? "zm-desktop-step--active" : ""}`}>
              <span className="zm-desktop-step-num">{snapshot.phase === "ready" ? "✓" : "3"}</span>
              本地就绪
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
                  <div className={`zm-desktop-email-suffix-group${busy ? " zm-desktop-email-suffix-group--disabled" : ""}`}>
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
                aria-busy={authFlowStage === "starting"}
                onClick={() => void handleHarvestNativeLogin()}
              >
                {authFlowStage === "starting" ? "正在启动邮箱…" : "已完成登录，启动邮箱"}
              </button>
            </div>
          </form>

          <p className="zm-desktop-keychain-note" data-testid="native-login-keychain-note">
            会话凭据仅保存在系统钥匙串（macOS Keychain），不落盘明文。
          </p>

          {feedback && (
            <p className="zm-desktop-feedback" data-testid="native-login-feedback">
              {feedback}
            </p>
          )}
        </div>
      )}

      {activeSlot === "integration_issue" && integrationStatus && (
        <div
          className={`zm-desktop-card ${integrationStatus.status === "degraded" ? "zm-desktop-card--error" : "zm-desktop-card--warn"}`}
          data-testid="desktop-integration-status-banner"
          aria-live="polite"
        >
          <div className="zm-desktop-card-header">
            <span
              className={`zm-desktop-card-icon ${integrationStatus.status === "degraded" ? "zm-desktop-card-icon--error" : "zm-desktop-card-icon--warn"}`}
              aria-hidden="true"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3l9 16H3l9-16z" />
                <path d="M12 9v4M12 16.5h.01" />
              </svg>
            </span>
            <div className="zm-desktop-card-heading">
              <h4 className="zm-desktop-card-title">
                {integrationStatus.status === "degraded" ? "本机 AI 接入未完成" : "本机 AI 接入需要处理"}
              </h4>
              <p className="zm-desktop-card-text">
                不影响打开邮箱。App 会在下次启动时自动重试；未知 CLI 和正在使用的 DSH profile 不会被强制改写。
              </p>
            </div>
            {queueBadge}
          </div>

          <div className="zm-desktop-detail-group" data-testid="desktop-integration-issues">
            {integrationIssues.map((issue) => (
              <div className="zm-desktop-integration-row" key={issue.key}>
                <div className="zm-desktop-integration-row-head">
                  <strong>{issue.label}</strong>
                  <span>{integrationStatusLabel(issue.status)}</span>
                </div>
                <p>{integrationIssueMessage(issue.code, issue.detail)}</p>
                {issue.code && <code>{issue.code}</code>}
              </div>
            ))}
          </div>

          <div className="zm-desktop-actions">
            <button
              type="button"
              className="zm-desktop-btn-primary"
              data-testid="desktop-integration-retry-btn"
              disabled={integrationBusy}
              aria-busy={integrationBusy}
              onClick={() => void handleRetryIntegration()}
            >
              {integrationBusy ? "正在重新检查…" : "重新检查"}
            </button>
            <button
              type="button"
              className="zm-desktop-btn-secondary"
              data-testid="desktop-integration-export-diagnostics-btn"
              disabled={integrationBusy}
              onClick={() => void handleExportIntegrationDiagnostics()}
            >
              导出脱敏诊断日志
            </button>
          </div>
          {integrationFeedback && (
            <p className="zm-desktop-feedback" data-testid="desktop-integration-feedback">
              {integrationFeedback}
            </p>
          )}
        </div>
      )}

      {activeSlot === "integration_ready" && (
        <div
          className="zm-desktop-card zm-desktop-card--success"
          data-testid="desktop-integration-ready-banner"
          aria-live="polite"
        >
          <div className="zm-desktop-card-header">
            <span className="zm-desktop-card-icon zm-desktop-card-icon--success" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="m5 12.5 4.2 4.2L19 7" />
              </svg>
            </span>
            <div className="zm-desktop-card-heading">
              <h4 className="zm-desktop-card-title">本机 AI 接入已同步</h4>
              <p className="zm-desktop-card-text">
                CLI、宿主 Skills 与 dsh-mail 都已指向当前 {BRAND_DISPLAY_NAME} App。
                {integrationStatus?.dshPlugin.profiles.length ? " 已打开的 DSH / Agent 需完整重启后加载新版本。" : ""}
              </p>
            </div>
            {queueBadge}
          </div>
          <div className="zm-desktop-actions">
            <button
              type="button"
              className="zm-desktop-btn-secondary"
              data-testid="desktop-integration-dismiss-btn"
              onClick={() => {
                setIntegrationReadyNotice(false);
                setIntegrationFeedback(null);
              }}
            >
              知道了
            </button>
          </div>
          {integrationFeedback && (
            <p className="zm-desktop-feedback" data-testid="desktop-integration-ready-feedback">
              {integrationFeedback}
            </p>
          )}
        </div>
      )}

      {activeSlot === "keychain" && (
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
              <h4 className="zm-desktop-card-title">系统钥匙串权限受限（已改用本机密钥文件）</h4>
              <p className="zm-desktop-card-text">
                当前系统钥匙串拒绝了加密密钥访问，登录会话已改用仅当前用户可读的本机密钥文件保存，更新和重启后无需重新登录。在系统钥匙串授权 {BRAND_DISPLAY_NAME} 后可恢复钥匙串保护。
              </p>
            </div>
            {queueBadge}
          </div>
        </div>
      )}
    </div>
  );
}
