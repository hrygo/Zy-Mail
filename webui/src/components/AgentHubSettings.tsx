import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AGENT_PROVIDER_ORDER,
  connectAgent,
  copyPromptToClipboard,
  disconnectAgent,
  ensureDesktopCliWrapperReady,
  fetchAgents,
  openAgentInstallPage,
  setDefaultAgent,
  useAgentHandoffContext,
  type AgentProviderId,
  type AgentTransport,
  type DesktopCliWrapperStatus,
  type ProviderAuthHealth,
  type ProviderCliHealth,
  type ProviderRuntimeHealth,
  type ProviderSkillHealth,
  type ProviderStatusDto,
} from "../agent-handoff";
import { hasTauriBridge } from "../utils/hostSurface";
import { ConfirmModal } from "./ConfirmModal";
import { Callout, StatusBadge, type StatusTone } from "./ui";

export interface AgentHubSettingsProps {
  isStandaloneDesktop?: boolean;
  onChanged?: () => void;
}

type ConnectIntent = "connect" | "reverify" | "sync_skill" | "redetect" | "save_custom_path";

const DUAL_TRANSPORT_PROVIDERS = new Set<AgentProviderId>(["codex", "claude"]);

function resolveDisplayTransport(provider: ProviderStatusDto): AgentTransport | null {
  if (provider.activeTransport === "headless" || provider.health.runtime === "headless_ready") {
    return "headless";
  }
  if (
    provider.activeTransport === "acp"
    && provider.health.runtime !== "not_installed"
    && provider.health.runtime !== "outdated_binary"
  ) {
    return "acp";
  }
  return null;
}

function isDualModeHeadless(provider: ProviderStatusDto): boolean {
  return (
    DUAL_TRANSPORT_PROVIDERS.has(provider.providerId)
    && (provider.activeTransport === "headless" || provider.health.runtime === "headless_ready")
  );
}

function runtimeBadge(state: ProviderRuntimeHealth): { label: string; tone: StatusTone } {
  switch (state) {
    case "acp_ready":
      return { label: "ACP 就绪", tone: "success" };
    case "headless_ready":
      return { label: "Headless 只读", tone: "warning" };
    case "outdated_binary":
      return { label: "版本过旧", tone: "danger" };
    case "not_installed":
      return { label: "未安装", tone: "neutral" };
  }
}

function authBadge(state: ProviderAuthHealth): { label: string; tone: StatusTone } {
  switch (state) {
    case "verified":
      return { label: "已验证登录", tone: "success" };
    case "likely_ready":
      return { label: "已检测到登录", tone: "info" };
    case "auth_required":
      return { label: "需要登录", tone: "warning" };
    case "unknown":
      return { label: "登录待验证", tone: "neutral" };
  }
}

function cliBadge(state: ProviderCliHealth): { label: string; tone: StatusTone } {
  switch (state) {
    case "ready":
      return { label: "CLI 就绪", tone: "success" };
    case "needs_fix":
      return { label: "CLI 待配置", tone: "warning" };
    case "conflict":
      return { label: "CLI 冲突", tone: "danger" };
  }
}

function skillBadge(state: ProviderSkillHealth): { label: string; tone: StatusTone } {
  switch (state) {
    case "current":
      return { label: "Skill 最新", tone: "success" };
    case "outdated":
      return { label: "Skill 待更新", tone: "warning" };
    case "missing":
      return { label: "Skill 未部署", tone: "neutral" };
  }
}

function sortInFixedOrder(list: ProviderStatusDto[]): ProviderStatusDto[] {
  const rank = new Map<AgentProviderId, number>(
    AGENT_PROVIDER_ORDER.map((id, idx) => [id, idx]),
  );
  return [...list].sort((a, b) => (rank.get(a.providerId) ?? 99) - (rank.get(b.providerId) ?? 99));
}

export function AgentHubSettings({
  isStandaloneDesktop,
  onChanged,
}: AgentHubSettingsProps) {
  const ctx = useAgentHandoffContext();
  const [localProviders, setLocalProviders] = useState<ProviderStatusDto[]>([]);
  const [localIsDesktopShell, setLocalIsDesktopShell] = useState(false);
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [busyProviderId, setBusyProviderId] = useState<AgentProviderId | null>(null);
  const [busyIntent, setBusyIntent] = useState<ConnectIntent | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackNotice, setFeedbackNotice] = useState<string | null>(null);
  const [expandedCustomPaths, setExpandedCustomPaths] = useState<Record<string, boolean>>({});
  const [customPathDrafts, setCustomPathDrafts] = useState<Record<string, string>>({});
  const [conflictModal, setConflictModal] = useState<{
    status: DesktopCliWrapperStatus;
    resolve: (confirmed: boolean) => void;
  } | null>(null);

  const refreshAgents = ctx?.refreshAgents;
  const ctxHasProviders = Boolean(ctx && ctx.providers.length > 0);
  const providerConfirmConflict = ctx?.confirmCliWrapperConflict;
  const didInitLoadRef = useRef(false);
  const mountedRef = useRef(true);
  const loadGenRef = useRef(0);
  const conflictModalRef = useRef(conflictModal);
  conflictModalRef.current = conflictModal;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadGenRef.current += 1;
      const pending = conflictModalRef.current;
      if (pending) {
        conflictModalRef.current = null;
        pending.resolve(false);
      }
    };
  }, []);

  const loadList = useCallback(
    async (refresh = false, options?: { preserveError?: boolean; force?: boolean }) => {
      const gen = ++loadGenRef.current;
      if (mountedRef.current) {
        if (refresh) setScanning(true);
        else setLoading(true);
        if (!options?.preserveError) {
          setFeedbackError(null);
        }
      }
      try {
        if (refreshAgents) {
          const res = await refreshAgents(refresh, options?.force ? { force: true } : undefined);
          if (!mountedRef.current || gen !== loadGenRef.current) return;
          if (res?.providers) {
            setLocalProviders(sortInFixedOrder(res.providers));
            setLocalIsDesktopShell(Boolean(res.isDesktopShell));
          }
        } else {
          const res = await fetchAgents({ refresh });
          if (!mountedRef.current || gen !== loadGenRef.current) return;
          if (res && Array.isArray(res.providers)) {
            setLocalProviders(sortInFixedOrder(res.providers));
            setLocalIsDesktopShell(Boolean(res.isDesktopShell));
          }
        }
      } catch (err) {
        if (!mountedRef.current || gen !== loadGenRef.current) return;
        if (!options?.preserveError) {
          setFeedbackError(err instanceof Error ? err.message : "无法读取本机 AI Agent 状态");
        }
      } finally {
        if (mountedRef.current && gen === loadGenRef.current) {
          setLoading(false);
          setScanning(false);
        }
      }
    },
    [refreshAgents],
  );

  useEffect(() => {
    if (didInitLoadRef.current) return;
    didInitLoadRef.current = true;
    if (ctxHasProviders) return;
    void loadList(false);
  }, [ctxHasProviders, loadList]);

  const providers = useMemo(() => {
    if (ctx && ctx.providers.length > 0) {
      return sortInFixedOrder(ctx.providers);
    }
    return localProviders;
  }, [ctx, localProviders]);

  const effectiveError = feedbackError || ctx?.error || null;
  const hasTauri = hasTauriBridge();
  const effectiveDesktop = isStandaloneDesktop ?? (hasTauri || localIsDesktopShell || Boolean(ctx?.isDesktopShell));

  const askConflictConfirmation = useCallback(
    (status: DesktopCliWrapperStatus): Promise<boolean> => {
      if (providerConfirmConflict) {
        return providerConfirmConflict(status);
      }
      return new Promise<boolean>((resolve) => {
        const entry = { status, resolve };
        conflictModalRef.current = entry;
        setConflictModal(entry);
      });
    },
    [providerConfirmConflict],
  );

  const handleConnect = async (
    provider: ProviderStatusDto,
    options?: { explicitCustomPath?: boolean; intent?: ConnectIntent },
  ) => {
    if (busyProviderId) return;
    const intent: ConnectIntent = options?.intent ?? (options?.explicitCustomPath ? "save_custom_path" : "connect");
    setBusyProviderId(provider.providerId);
    setBusyIntent(intent);
    setFeedbackError(null);
    setFeedbackNotice(null);
    try {
      // Desktop 5-state CLI Wrapper pre-connect convergence (03 §4.1–§4.2).
      // Aborts immediately without calling /connect on cancel or invoke error.
      if (hasTauri) {
        const wrapperResult = await ensureDesktopCliWrapperReady({
          confirmConflict: askConflictConfirmation,
        });
        if (!wrapperResult.ok) {
          if (!wrapperResult.cancelled) {
            setFeedbackError(wrapperResult.error || "CLI Wrapper 配置失败，已中止接入");
          }
          return;
        }
      }

      const body: { setAsDefault?: boolean; customBinaryPath?: string | null } = {};
      if (options?.explicitCustomPath) {
        const rawDraft = Object.prototype.hasOwnProperty.call(customPathDrafts, provider.providerId)
          ? customPathDrafts[provider.providerId]
          : (provider.customBinaryPath ?? "");
        const draft = rawDraft.trim();
        body.customBinaryPath = draft.length > 0 ? draft : null;
      }

      const result = await connectAgent(provider.providerId, body);
      if (options?.explicitCustomPath) {
        setCustomPathDrafts((prev) => {
          if (!Object.prototype.hasOwnProperty.call(prev, provider.providerId)) return prev;
          const next = { ...prev };
          delete next[provider.providerId];
          return next;
        });
      }

      const connectedTransport = result?.handshake?.transport ?? result?.provider?.activeTransport ?? null;
      if (intent === "redetect") {
        if (connectedTransport === "acp") {
          setFeedbackNotice(`${provider.displayName} 已检测到 ACP 适配器并升级为 ACP 完整模式`);
        } else {
          setFeedbackNotice(`${provider.displayName} 已完成检测，当前仍为 Headless L1 只读模式`);
        }
      } else if (intent === "reverify") {
        setFeedbackNotice(
          connectedTransport === "acp" && isDualModeHeadless(provider)
            ? `${provider.displayName} 重新验证通过，已升级为 ACP 完整模式`
            : `${provider.displayName} 重新验证成功`,
        );
      } else if (intent === "sync_skill") {
        setFeedbackNotice(`${provider.displayName} Skill 同步成功`);
      } else {
        setFeedbackNotice(
          connectedTransport === "headless"
            ? `${provider.displayName} 已按 Headless L1 只读模式接入`
            : `${provider.displayName} 接入并校验成功`,
        );
      }

      await loadList(false, { force: true });
      onChanged?.();
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : `接入 ${provider.displayName} 失败`);
      await loadList(false, { preserveError: true, force: true });
    } finally {
      setBusyProviderId(null);
      setBusyIntent(null);
    }
  };

  const handleCopyUpgradeCommand = async (provider: ProviderStatusDto, command: string) => {
    setFeedbackError(null);
    setFeedbackNotice(null);
    const copied = await copyPromptToClipboard(command);
    if (copied) {
      setFeedbackNotice(
        `已复制 ${provider.displayName} 的 ACP 适配器安装命令，安装完成后可点击「重新检测」升级为 ACP 完整模式`,
      );
    } else {
      setFeedbackError(`无法自动复制 ${provider.displayName} 的安装命令，请手动复制：${command}`);
    }
  };

  const handleSetDefault = async (provider: ProviderStatusDto) => {
    if (busyProviderId) return;
    setBusyProviderId(provider.providerId);
    setFeedbackError(null);
    setFeedbackNotice(null);
    try {
      await setDefaultAgent(provider.providerId);
      setFeedbackNotice(`已将 ${provider.displayName} 设为默认 Agent`);
      await loadList(false, { force: true });
      onChanged?.();
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : `切换默认 Agent 失败`);
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleDisconnect = async (provider: ProviderStatusDto) => {
    if (busyProviderId) return;
    setBusyProviderId(provider.providerId);
    setFeedbackError(null);
    setFeedbackNotice(null);
    try {
      await disconnectAgent(provider.providerId);
      setFeedbackNotice(`已断开 ${provider.displayName}`);
      await loadList(false, { force: true });
      onChanged?.();
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : `断开 ${provider.displayName} 失败`);
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleOpenInstallPage = async (provider: ProviderStatusDto) => {
    setFeedbackError(null);
    try {
      await openAgentInstallPage(provider.providerId, provider.installPageUrl);
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : "无法打开官方下载页");
    }
  };

  return (
    <section
      className="settings-card agent-hub"
      data-testid="agent-hub-settings"
      aria-label="AI Agent 接入中心"
    >
      <div className="settings-card__head">
        <div>
          <h3 className="settings-card__title">AI Agent 接入中心</h3>
          <p className="settings-card__desc">
            一键接入本机已安装的 AI Agent 客户端，复用其已有登录凭据并自动同步 zy-mail Skill。
          </p>
        </div>
        <div className="settings-pref-actions">
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            data-testid="agent-hub-rescan"
            disabled={scanning || loading}
            aria-busy={scanning || undefined}
            onClick={() => void loadList(true)}
          >
            {scanning ? "正在扫描…" : "重新扫描"}
          </button>
        </div>
      </div>

      {effectiveError && (
        <Callout tone="danger" live="assertive" compact data-testid="agent-hub-error">
          {effectiveError}
        </Callout>
      )}
      {feedbackNotice && (
        <Callout tone="success" live="polite" compact data-testid="agent-hub-notice">
          {feedbackNotice}
        </Callout>
      )}

      {loading && providers.length === 0 ? (
        <p className="settings-card__desc">正在检测本机 AI Agent…</p>
      ) : (
        <div className="agent-hub__list" data-testid="agent-hub-provider-list">
          {providers.map((provider) => {
            const rt = runtimeBadge(provider.health.runtime);
            const auth = authBadge(provider.health.auth);
            const cli = cliBadge(provider.health.cli);
            const skill = skillBadge(provider.health.skill);
            const isBusy = busyProviderId === provider.providerId;
            const isInstalled = provider.health.runtime !== "not_installed";
            const displayTransport = resolveDisplayTransport(provider);
            const showHeadlessBanner = isDualModeHeadless(provider);
            const upgradeCommand = provider.acpUpgradeCommand?.trim() || "";
            const customOpen = Boolean(expandedCustomPaths[provider.providerId]);
            const draftPath = customPathDrafts[provider.providerId] ?? provider.customBinaryPath ?? "";

            return (
              <article
                key={provider.providerId}
                data-testid={`agent-provider-card-${provider.providerId}`}
                className={`agent-hub__card${provider.isDefault ? " agent-hub__card--default" : ""}`}
              >
                <div className="agent-hub__card-head">
                  <div className="agent-hub__card-title-group">
                    <h4 className="agent-hub__card-title">{provider.displayName}</h4>
                    {provider.isDefault && (
                      <StatusBadge tone="info" size="xs" shape="pill">
                        默认
                      </StatusBadge>
                    )}
                    {provider.enabled ? (
                      <StatusBadge tone="success" size="xs" shape="pill">
                        已接入
                      </StatusBadge>
                    ) : (
                      <StatusBadge tone="neutral" size="xs" shape="pill">
                        未接入
                      </StatusBadge>
                    )}
                    {displayTransport === "acp" && (
                      <StatusBadge
                        tone="info"
                        size="xs"
                        shape="pill"
                        data-testid={`agent-transport-badge-${provider.providerId}`}
                      >
                        ACP 完整模式
                      </StatusBadge>
                    )}
                    {displayTransport === "headless" && (
                      <StatusBadge
                        tone="warning"
                        size="xs"
                        shape="pill"
                        data-testid={`agent-transport-badge-${provider.providerId}`}
                      >
                        Headless L1 只读模式
                      </StatusBadge>
                    )}
                  </div>
                </div>

                {/* 4-dimension health badges: runtime / auth / cli / skill */}
                <div className="agent-hub__health-grid" data-testid={`agent-health-${provider.providerId}`}>
                  <StatusBadge tone={rt.tone} size="sm" shape="pill">{rt.label}</StatusBadge>
                  <StatusBadge tone={auth.tone} size="sm" shape="pill">{auth.label}</StatusBadge>
                  <StatusBadge tone={cli.tone} size="sm" shape="pill">{cli.label}</StatusBadge>
                  <StatusBadge tone={skill.tone} size="sm" shape="pill">{skill.label}</StatusBadge>
                </div>

                {showHeadlessBanner && (
                  <Callout
                    tone="warning"
                    compact
                    title="Headless L1 只读模式"
                    data-testid={`agent-headless-banner-${provider.providerId}`}
                  >
                    <div className="agent-run-drawer__traces">
                      <p className="agent-md__p">
                        当前模式仅允许 L1 只读分析（不写入草稿或待办）。安装官方 ACP 适配器后可升级为 ACP 完整模式。
                      </p>
                      {upgradeCommand && (
                        <code
                          className="agent-run-drawer__trace-cmd"
                          data-testid={`agent-acp-upgrade-cmd-${provider.providerId}`}
                        >
                          {upgradeCommand}
                        </code>
                      )}
                      {(upgradeCommand || provider.enabled) && (
                        <div className="agent-hub__actions">
                          {upgradeCommand && (
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary"
                              data-testid={`agent-copy-acp-cmd-${provider.providerId}`}
                              onClick={() => void handleCopyUpgradeCommand(provider, upgradeCommand)}
                            >
                              复制 ACP 适配器安装命令
                            </button>
                          )}
                          {provider.enabled && (
                            <button
                              type="button"
                              className="btn btn-xs btn-primary"
                              data-testid={`agent-redetect-${provider.providerId}`}
                              disabled={busyProviderId !== null}
                              aria-busy={(isBusy && busyIntent === "redetect") || undefined}
                              onClick={() => void handleConnect(provider, { intent: "redetect" })}
                            >
                              {isBusy && busyIntent === "redetect" ? "正在检测…" : "重新检测"}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </Callout>
                )}

                {provider.health.runtime === "outdated_binary" && (
                  <Callout
                    tone="danger"
                    compact
                    title="客户端版本过旧，需要升级"
                    data-testid={`agent-outdated-notice-${provider.providerId}`}
                  >
                    <div className="agent-run-drawer__traces">
                      <p className="agent-md__p">
                        {provider.minVersionHint
                          ? `最低版本要求：${provider.minVersionHint}。请升级客户端后点击「重新扫描」或「重新验证」。`
                          : "当前检测到的客户端不支持所需协议版本，请升级后重试。"}
                      </p>
                      <div className="agent-hub__actions">
                        {hasTauri ? (
                          <button
                            type="button"
                            className="btn btn-xs btn-secondary"
                            data-testid={`agent-outdated-install-${provider.providerId}`}
                            onClick={() => void handleOpenInstallPage(provider)}
                          >
                            前往官方升级
                          </button>
                        ) : (
                          <a
                            href={provider.installPageUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn btn-xs btn-secondary agent-hub__install-link"
                            data-testid={`agent-outdated-install-${provider.providerId}`}
                          >
                            前往官方升级
                          </a>
                        )}
                      </div>
                    </div>
                  </Callout>
                )}
                {provider.health.auth === "auth_required" && provider.health.loginHint && (
                  <p className="agent-hub__hint">{provider.health.loginHint}</p>
                )}
                {!effectiveDesktop && provider.health.cli !== "ready" && provider.health.cliFixCommand && (
                  <p className="agent-hub__hint">
                    全局 CLI 命令配置参考：<code>{provider.health.cliFixCommand}</code>
                  </p>
                )}

                <div className="agent-hub__actions">
                  {provider.enabled ? (
                    <>
                      {!provider.isDefault && (
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          data-testid={`agent-set-default-${provider.providerId}`}
                          disabled={busyProviderId !== null}
                          onClick={() => void handleSetDefault(provider)}
                        >
                          设为默认
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        data-testid={`agent-reverify-${provider.providerId}`}
                        disabled={busyProviderId !== null}
                        aria-busy={(isBusy && busyIntent === "reverify") || undefined}
                        onClick={() => void handleConnect(provider, { intent: "reverify" })}
                      >
                        重新验证
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        data-testid={`agent-sync-skill-${provider.providerId}`}
                        disabled={busyProviderId !== null}
                        aria-busy={(isBusy && busyIntent === "sync_skill") || undefined}
                        onClick={() => void handleConnect(provider, { intent: "sync_skill" })}
                      >
                        同步 Skill
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        data-testid={`agent-disconnect-${provider.providerId}`}
                        disabled={busyProviderId !== null}
                        onClick={() => void handleDisconnect(provider)}
                      >
                        断开
                      </button>
                    </>
                  ) : isInstalled ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      data-testid={`agent-connect-${provider.providerId}`}
                      disabled={busyProviderId !== null}
                      aria-busy={(isBusy && busyIntent === "connect") || undefined}
                      onClick={() =>
                        void handleConnect(provider, {
                          intent: "connect",
                          explicitCustomPath: Object.prototype.hasOwnProperty.call(
                            customPathDrafts,
                            provider.providerId,
                          ),
                        })
                      }
                    >
                      {isBusy && busyIntent === "connect" ? "正在接入…" : "一键接入"}
                    </button>
                  ) : (
                    <>
                      {hasTauri ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          data-testid={`agent-install-${provider.providerId}`}
                          onClick={() => void handleOpenInstallPage(provider)}
                        >
                          获取官方客户端
                        </button>
                      ) : (
                        <a
                          href={provider.installPageUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-sm btn-secondary agent-hub__install-link"
                          data-testid={`agent-install-${provider.providerId}`}
                        >
                          获取官方客户端
                        </a>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={scanning}
                        onClick={() => void loadList(true)}
                      >
                        重新扫描
                      </button>
                    </>
                  )}
                </div>

                {/* Collapsible custom binary path */}
                <div className="agent-hub__custom-path">
                  <button
                    type="button"
                    className="agent-hub__custom-path-toggle"
                    aria-expanded={customOpen}
                    data-testid={`agent-custom-path-toggle-${provider.providerId}`}
                    onClick={() =>
                      setExpandedCustomPaths((prev) => ({
                        ...prev,
                        [provider.providerId]: !prev[provider.providerId],
                      }))
                    }
                  >
                    {customOpen ? "收起自定义可执行文件路径" : "自定义可执行文件路径"}
                  </button>
                  {customOpen && (
                    <div className="agent-hub__custom-path-row">
                      <input
                        type="text"
                        className="zy-input zy-input--sm"
                        aria-label={`${provider.displayName} 自定义可执行文件路径`}
                        data-testid={`agent-custom-path-input-${provider.providerId}`}
                        placeholder="留空则使用默认自动探测路径"
                        value={draftPath}
                        onChange={(event) =>
                          setCustomPathDrafts((prev) => ({
                            ...prev,
                            [provider.providerId]: event.target.value,
                          }))
                        }
                      />
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        data-testid={`agent-custom-path-save-${provider.providerId}`}
                        disabled={busyProviderId !== null}
                        aria-busy={(isBusy && busyIntent === "save_custom_path") || undefined}
                        onClick={() =>
                          void handleConnect(provider, {
                            intent: "save_custom_path",
                            explicitCustomPath: true,
                          })
                        }
                      >
                        保存并接入
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {!providerConfirmConflict && (
        <ConfirmModal
          isOpen={conflictModal !== null}
          title="检测到外部 zy-mail 命令行冲突"
          message={`目标路径${conflictModal?.status.wrapperPath ? `（${conflictModal.status.wrapperPath}）` : ""}已存在未归属的 zy-mail 文件。是否先自动备份原文件并接管为当前桌面 App 托管命令？`}
          confirmText="备份并接管"
          cancelText="取消接入"
          onConfirm={() => {
            const current = conflictModalRef.current;
            conflictModalRef.current = null;
            setConflictModal(null);
            current?.resolve(true);
          }}
          onCancel={() => {
            const current = conflictModalRef.current;
            conflictModalRef.current = null;
            setConflictModal(null);
            current?.resolve(false);
          }}
        />
      )}
    </section>
  );
}
