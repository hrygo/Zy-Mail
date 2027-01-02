import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  computeActiveSlotKey,
  handoffAgentPrompt,
  useAgentHandoffContext,
  type AgentHandoffMeta,
  type AgentHandoffSourceKind,
  type AgentProviderId,
  type DesktopCliWrapperStatus,
} from "../agent-handoff";
import { ConfirmModal } from "./ConfirmModal";

export type AgentPromptActionProps = {
  prompt: string;
  label?: string;
  resetKey: string | number;
  compact?: boolean;
  align?: "start" | "end";
  sourceKind?: AgentHandoffSourceKind;
  meta?: AgentHandoffMeta;
};

export function AgentPromptAction({
  prompt,
  label = "交给 Agent",
  resetKey,
  compact = false,
  align = "end",
  sourceKind = "email",
  meta,
}: AgentPromptActionProps) {
  const ctx = useAgentHandoffContext();
  const [delivery, setDelivery] = useState<"idle" | "copied">("idle");
  const [error, setError] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [conflictModal, setConflictModal] = useState<{
    status: DesktopCliWrapperStatus;
    resolve: (confirmed: boolean) => void;
  } | null>(null);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGeneration = useRef(0);

  useEffect(() => {
    copyGeneration.current += 1;
    if (copyTimer.current) clearTimeout(copyTimer.current);
    setDelivery("idle");
    setError(false);
    setMenuOpen(false);
    setQuickOpen(false);
    setQuickError(null);
  }, [resetKey, prompt]);

  useEffect(() => () => {
    copyGeneration.current += 1;
    if (copyTimer.current) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  }, []);

  useEffect(() => {
    if (!menuOpen && !quickOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
        setQuickOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        setQuickOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen, quickOpen]);

  const copyPrompt = async () => {
    const generation = ++copyGeneration.current;
    if (copyTimer.current) clearTimeout(copyTimer.current);
    setDelivery("idle");
    setError(false);
    try {
      const result = await handoffAgentPrompt({ sourceKind, prompt, meta });
      if (generation !== copyGeneration.current) return;
      if (result.delivery === "clipboard") {
        setDelivery("copied");
        copyTimer.current = setTimeout(() => setDelivery("idle"), 2200);
        return;
      }
      setError(true);
      copyTimer.current = setTimeout(() => setError(false), 2600);
      return;
    } catch {
      if (generation !== copyGeneration.current) return;
      setError(true);
      copyTimer.current = setTimeout(() => setError(false), 2600);
    }
  };

  const sizeClass = compact ? "btn-xs" : "btn-sm";
  const isSuccess = delivery === "copied";

  // Fallback to pure clipboard-only mode when mounted outside AgentHandoffProvider
  // (e.g., isolated unit tests like AgentPromptAction.test.tsx / MailDetailAgentPrompts.test.tsx).
  if (!ctx) {
    return (
      <div className="agent-prompt-action__wrap">
        <button
          type="button"
          onClick={() => void copyPrompt()}
          aria-label={label}
          className={`btn ${sizeClass} agent-prompt-action__btn${isSuccess ? " agent-prompt-action__btn--copied" : ""}`}
        >
          <span
            data-copy-label
            aria-hidden={isSuccess}
            className="agent-prompt-action__label"
            style={{ visibility: isSuccess ? "hidden" : "visible" }}
          >
            <span aria-hidden="true" className="agent-prompt-action__star">✦</span>
            {label}
          </span>
          {isSuccess && (
            <span
              data-copy-success
              aria-hidden="true"
              className="agent-prompt-action__success"
            >
              ✓ 已复制
            </span>
          )}
        </button>

        <div
          className="agent-prompt-action__feedback"
          style={{
            position: "absolute",
            zIndex: "var(--layer-dropdown)",
            top: "calc(100% + var(--space-1))",
            ...(align === "start" ? { left: 0 } : { right: 0 }),
          }}
        >
          <span role="status">
            {delivery === "copied" && (
              <span className="agent-prompt-action__toast">
                已复制，可直接粘贴给 Agent
              </span>
            )}
          </span>
          <span role="alert">
            {error && (
              <span className="agent-prompt-action__toast agent-prompt-action__toast--warning">
                复制失败，请重试
              </span>
            )}
          </span>
        </div>
      </div>
    );
  }

  const activeSlotKey = computeActiveSlotKey(sourceKind, meta, resetKey);
  const activeRun = ctx.activeRunsBySlot[activeSlotKey];
  const isSlotRunning = Boolean(
    activeRun && (activeRun.status === "running" || activeRun.status === "waiting_permission"),
  );

  const enabledProviders = useMemo(
    () => ctx.providers.filter((provider) => provider.enabled),
    [ctx.providers],
  );
  const defaultProvider = useMemo(() => {
    if (ctx.defaultProviderId) {
      const matched = enabledProviders.find((p) => p.providerId === ctx.defaultProviderId);
      if (matched) return matched;
    }
    return enabledProviders[0] ?? null;
  }, [ctx.defaultProviderId, enabledProviders]);

  const otherEnabledProviders = useMemo(
    () => enabledProviders.filter((p) => p.providerId !== defaultProvider?.providerId),
    [enabledProviders, defaultProvider],
  );

  const readyProvider = useMemo(
    () =>
      ctx.providers
        .filter((p) => p.health.runtime === "acp_ready" || p.health.runtime === "headless_ready")
        .sort((a, b) => a.priority - b.priority)[0] ?? null,
    [ctx.providers],
  );

  const primaryLabel = isSlotRunning
    ? `${defaultProvider?.displayName ?? "Agent"} 运行中…`
    : defaultProvider
      ? (label === "交给 Agent" ? `交给 ${defaultProvider.displayName}` : label)
      : label;

  const askConflictConfirmation = (status: DesktopCliWrapperStatus): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      setConflictModal({ status, resolve });
    });

  const handlePrimaryClick = () => {
    setMenuOpen(false);
    if (isSlotRunning && activeRun) {
      ctx.openDrawerForRun(activeRun.runId, { sourceKind, meta, resetKey, prompt });
      return;
    }
    if (defaultProvider) {
      setQuickOpen(false);
      void ctx.startRun({ sourceKind, prompt, meta, resetKey });
      return;
    }
    setQuickError(null);
    setQuickOpen((prev) => !prev);
  };

  const handleOneShotProvider = (providerId: AgentProviderId) => {
    setMenuOpen(false);
    setQuickOpen(false);
    void ctx.startRun({ sourceKind, prompt, meta, resetKey, providerId });
  };

  const handleQuickConnectAndRun = async () => {
    if (!readyProvider || quickBusy) return;
    setQuickBusy(true);
    setQuickError(null);
    try {
      const result = await ctx.quickConnectAndRun({
        providerId: readyProvider.providerId,
        sourceKind,
        prompt,
        meta,
        resetKey,
        confirmConflict: askConflictConfirmation,
      });
      if (result.connected) {
        setQuickOpen(false);
      } else if (!result.cancelled) {
        setQuickError(result.error || "接入失败，请前往接入中心查看详情");
      }
    } finally {
      setQuickBusy(false);
    }
  };

  const alignClass = align === "start" ? "start" : "end";

  return (
    <div
      ref={wrapRef}
      className="agent-prompt-action__wrap"
      data-active-slot-key={activeSlotKey}
    >
      <div className="agent-prompt-action__split">
        <button
          type="button"
          onClick={handlePrimaryClick}
          aria-label={primaryLabel}
          aria-busy={isSlotRunning || undefined}
          className={`btn ${sizeClass} agent-prompt-action__btn agent-prompt-action__btn--primary-split${isSuccess ? " agent-prompt-action__btn--copied" : ""}${isSlotRunning ? " agent-prompt-action__btn--running" : ""}`}
        >
          <span
            data-copy-label
            aria-hidden={isSuccess}
            className="agent-prompt-action__label"
            style={{ visibility: isSuccess ? "hidden" : "visible" }}
          >
            {isSlotRunning ? (
              <span aria-hidden="true" className="agent-prompt-action__pulse" />
            ) : (
              <span aria-hidden="true" className="agent-prompt-action__star">✦</span>
            )}
            {primaryLabel}
          </span>
          {isSuccess && (
            <span
              data-copy-success
              aria-hidden="true"
              className="agent-prompt-action__success"
            >
              ✓ 已复制
            </span>
          )}
        </button>

        <button
          type="button"
          aria-label="更多 Agent 操作"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          className={`btn ${sizeClass} agent-prompt-action__split-caret`}
          onClick={() => {
            setQuickOpen(false);
            setMenuOpen((prev) => !prev);
          }}
        >
          <span aria-hidden="true">▾</span>
        </button>
      </div>

      {menuOpen && (
        <div
          role="menu"
          aria-label="Agent 操作菜单"
          className={`agent-prompt-action__menu agent-prompt-action__menu--${alignClass}`}
          style={{ zIndex: "var(--layer-dropdown)" }}
        >
          {otherEnabledProviders.map((provider) => (
            <button
              key={provider.providerId}
              type="button"
              role="menuitem"
              className="agent-prompt-action__menu-item"
              onClick={() => handleOneShotProvider(provider.providerId)}
            >
              <span>本次交给 {provider.displayName}</span>
            </button>
          ))}
          {otherEnabledProviders.length > 0 && (
            <div className="agent-prompt-action__menu-divider" role="separator" />
          )}
          <button
            type="button"
            role="menuitem"
            className="agent-prompt-action__menu-item"
            onClick={() => {
              setMenuOpen(false);
              void copyPrompt();
            }}
          >
            <span>仅复制提示词</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="agent-prompt-action__menu-item"
            onClick={() => {
              setMenuOpen(false);
              ctx.openAgentHub();
            }}
          >
            <span>打开 AI Agent 接入中心…</span>
          </button>
        </div>
      )}

      {quickOpen && !defaultProvider && (
        <div
          role="dialog"
          aria-label="快速接入 AI Agent"
          data-testid="agent-quick-connect-popover"
          className={`agent-prompt-action__quick-connect agent-prompt-action__quick-connect--${alignClass}`}
          style={{ zIndex: "var(--layer-dropdown)" }}
        >
          {readyProvider ? (
            <>
              <p className="agent-prompt-action__quick-title">
                检测到 {readyProvider.displayName} → 一键接入并开始分析
              </p>
              <p className="agent-prompt-action__quick-desc">
                复用本机已安装的 {readyProvider.displayName}，自动同步 zy-mail Skill 并开启会话。
              </p>
              {quickError && (
                <p role="alert" className="agent-prompt-action__quick-desc">
                  {quickError}
                </p>
              )}
              <div className="agent-prompt-action__quick-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={quickBusy}
                  aria-busy={quickBusy || undefined}
                  onClick={() => void handleQuickConnectAndRun()}
                >
                  {quickBusy ? "正在接入…" : "一键接入并开始分析"}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => {
                    setQuickOpen(false);
                    void copyPrompt();
                  }}
                >
                  仅复制提示词
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="agent-prompt-action__quick-title">尚未接入本机 AI Agent</p>
              <p className="agent-prompt-action__quick-desc">
                请前往接入中心安装或接入 WorkBuddy / Codex / Claude 等本机客户端，或直接复制提示词。
              </p>
              <div className="agent-prompt-action__quick-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    setQuickOpen(false);
                    ctx.openAgentHub();
                  }}
                >
                  打开 AI Agent 接入中心…
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => {
                    setQuickOpen(false);
                    void copyPrompt();
                  }}
                >
                  仅复制提示词
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <div
        className="agent-prompt-action__feedback"
        style={{
          position: "absolute",
          zIndex: "var(--layer-dropdown)",
          top: "calc(100% + var(--space-1))",
          ...(align === "start" ? { left: 0 } : { right: 0 }),
        }}
      >
        <span role="status">
          {delivery === "copied" && (
            <span className="agent-prompt-action__toast">
              已复制，可直接粘贴给 Agent
            </span>
          )}
        </span>
        <span role="alert">
          {error && (
            <span className="agent-prompt-action__toast agent-prompt-action__toast--warning">
              复制失败，请重试
            </span>
          )}
        </span>
      </div>

      <ConfirmModal
        isOpen={conflictModal !== null}
        title="检测到外部 zy-mail 命令行冲突"
        message={`目标路径${conflictModal?.status.wrapperPath ? `（${conflictModal.status.wrapperPath}）` : ""}已存在未归属的 zy-mail 文件。是否先自动备份原文件并接管为当前桌面 App 托管命令？`}
        confirmText="备份并接管"
        cancelText="取消接入"
        onConfirm={() => {
          const current = conflictModal;
          setConflictModal(null);
          current?.resolve(true);
        }}
        onCancel={() => {
          const current = conflictModal;
          setConflictModal(null);
          current?.resolve(false);
        }}
      />
    </div>
  );
}
