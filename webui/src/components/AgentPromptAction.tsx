import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  computeActiveSlotKey,
  handoffAgentPrompt,
  useAgentHandoffContext,
  type AgentHandoffContextValue,
  type AgentHandoffMeta,
  type AgentHandoffSourceKind,
  type AgentProviderId,
} from "../agent-handoff";

export type AgentPromptActionProps = {
  prompt: string;
  label?: string;
  resetKey: string | number;
  compact?: boolean;
  align?: "start" | "end";
  sourceKind?: AgentHandoffSourceKind;
  meta?: AgentHandoffMeta;
  disabled?: boolean;
  primaryButtonTestId?: string;
  onRunStarted?: () => void;
  onCopied?: () => void;
  onCopyFallback?: () => void;
};

function useClipboardCopyAction({
  prompt,
  resetKey,
  sourceKind,
  meta,
  onCopied,
  onCopyFallback,
}: {
  prompt: string;
  resetKey: string | number;
  sourceKind: AgentHandoffSourceKind;
  meta?: AgentHandoffMeta;
  onCopied?: () => void;
  onCopyFallback?: () => void;
}) {
  const [delivery, setDelivery] = useState<"idle" | "copied">("idle");
  const [error, setError] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGeneration = useRef(0);

  useEffect(() => {
    copyGeneration.current += 1;
    if (copyTimer.current) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
    setDelivery("idle");
    setError(false);
  }, [resetKey, prompt]);

  useEffect(() => () => {
    copyGeneration.current += 1;
    if (copyTimer.current) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  }, []);

  const copyPrompt = async () => {
    const generation = ++copyGeneration.current;
    if (copyTimer.current) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
    setDelivery("idle");
    setError(false);
    try {
      const result = await handoffAgentPrompt({ sourceKind, prompt, meta });
      if (generation !== copyGeneration.current) return;
      if (result.delivery === "clipboard") {
        setDelivery("copied");
        onCopied?.();
        copyTimer.current = setTimeout(() => setDelivery("idle"), 2200);
        return;
      }
      setError(true);
      onCopyFallback?.();
      copyTimer.current = setTimeout(() => setError(false), 2600);
    } catch {
      if (generation !== copyGeneration.current) return;
      setError(true);
      onCopyFallback?.();
      copyTimer.current = setTimeout(() => setError(false), 2600);
    }
  };

  return { delivery, error, copyPrompt };
}

function StandaloneClipboardAction({
  prompt,
  label,
  resetKey,
  compact,
  align,
  sourceKind,
  meta,
  disabled,
  primaryButtonTestId,
  onCopied,
  onCopyFallback,
}: Required<Pick<AgentPromptActionProps, "prompt" | "label" | "resetKey" | "compact" | "align" | "sourceKind">> & {
  meta?: AgentHandoffMeta;
  disabled?: boolean;
  primaryButtonTestId?: string;
  onCopied?: () => void;
  onCopyFallback?: () => void;
}) {
  const { delivery, error, copyPrompt } = useClipboardCopyAction({
    prompt,
    resetKey,
    sourceKind,
    meta,
    onCopied,
    onCopyFallback,
  });
  const sizeClass = compact ? "btn-xs" : "btn-sm";
  const isSuccess = delivery === "copied";

  return (
    <div className="agent-prompt-action__wrap">
      <button
        type="button"
        data-testid={primaryButtonTestId}
        disabled={disabled}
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

function ConnectedAgentPromptAction({
  ctx,
  prompt,
  label,
  resetKey,
  compact,
  align,
  sourceKind,
  meta,
  disabled = false,
  primaryButtonTestId,
  onRunStarted,
  onCopied,
  onCopyFallback,
}: Required<Pick<AgentPromptActionProps, "prompt" | "label" | "resetKey" | "compact" | "align" | "sourceKind">> & {
  meta?: AgentHandoffMeta;
  disabled?: boolean;
  primaryButtonTestId?: string;
  onRunStarted?: () => void;
  onCopied?: () => void;
  onCopyFallback?: () => void;
  ctx: AgentHandoffContextValue;
}) {
  const { delivery, error, copyPrompt } = useClipboardCopyAction({
    prompt,
    resetKey,
    sourceKind,
    meta,
    onCopied,
    onCopyFallback,
  });
  const [menuOpen, setMenuOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const primaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const caretBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const quickGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      quickGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    quickGenRef.current += 1;
    setMenuOpen(false);
    setQuickOpen(false);
    setQuickBusy(false);
    setQuickError(null);
  }, [resetKey, prompt]);

  useEffect(() => {
    if (!menuOpen) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    items[0]?.focus({ preventScroll: true });
  }, [menuOpen]);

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
        event.preventDefault();
        event.stopPropagation();
        const wasMenuOpen = menuOpen;
        setMenuOpen(false);
        setQuickOpen(false);
        (wasMenuOpen ? caretBtnRef.current : primaryBtnRef.current)?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen, quickOpen]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex = 0;
    if (event.key === "ArrowDown") {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
    } else if (event.key === "ArrowUp") {
      nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    }
    items[nextIndex]?.focus({ preventScroll: true });
  };

  const activeSlotKey = computeActiveSlotKey(sourceKind, meta, resetKey);
  const activeRun = ctx.activeRunsBySlot[activeSlotKey];
  const isSlotStarting = Boolean(ctx.startingSlots?.[activeSlotKey]);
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

  const runningProviderName = useMemo(() => {
    if (!activeRun) return defaultProvider?.displayName ?? "Agent";
    return (
      ctx.providers.find((p) => p.providerId === activeRun.providerId)?.displayName
      ?? defaultProvider?.displayName
      ?? "Agent"
    );
  }, [ctx.providers, activeRun, defaultProvider]);

  const primaryLabel = isSlotRunning
    ? `${runningProviderName} 运行中…`
    : defaultProvider
      ? (label === "交给 Agent" ? `交给 ${defaultProvider.displayName}` : label)
      : label;

  const sizeClass = compact ? "btn-xs" : "btn-sm";
  const isSuccess = delivery === "copied";
  const isBusy = isSlotRunning || isSlotStarting;

  const handlePrimaryClick = () => {
    setMenuOpen(false);
    if (isSlotRunning && activeRun) {
      ctx.openDrawerForRun(activeRun.runId, { sourceKind, meta, resetKey, prompt });
      return;
    }
    if (isSlotStarting || disabled) {
      return;
    }
    if (defaultProvider) {
      setQuickOpen(false);
      void Promise.resolve(ctx.startRun({ sourceKind, prompt, meta, resetKey })).then(
        (result) => {
          if (mountedRef.current && result?.ok) {
            onRunStarted?.();
          }
        },
        () => {},
      );
      return;
    }
    setQuickError(null);
    setQuickOpen((prev) => !prev);
  };

  const handleOneShotProvider = (providerId: AgentProviderId) => {
    setMenuOpen(false);
    setQuickOpen(false);
    if (isSlotRunning || isSlotStarting || disabled) return;
    void Promise.resolve(ctx.startRun({ sourceKind, prompt, meta, resetKey, providerId })).then(
      (result) => {
        if (mountedRef.current && result?.ok) {
          onRunStarted?.();
        }
      },
      () => {},
    );
  };

  const handleQuickConnectAndRun = async () => {
    if (!readyProvider || quickBusy || disabled) return;
    const gen = ++quickGenRef.current;
    setQuickBusy(true);
    setQuickError(null);
    try {
      const result = await ctx.quickConnectAndRun({
        providerId: readyProvider.providerId,
        sourceKind,
        prompt,
        meta,
        resetKey,
        confirmConflict: ctx.confirmCliWrapperConflict,
      });
      if (!mountedRef.current || gen !== quickGenRef.current) return;
      if (result.connected) {
        setQuickOpen(false);
        if (result.ok) {
          onRunStarted?.();
        }
      } else if (!result.cancelled) {
        setQuickError(result.error || "接入失败，请前往接入中心查看详情");
      }
    } finally {
      if (mountedRef.current && gen === quickGenRef.current) {
        setQuickBusy(false);
      }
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
          ref={primaryBtnRef}
          type="button"
          data-testid={primaryButtonTestId}
          disabled={isSlotRunning ? false : disabled}
          onClick={handlePrimaryClick}
          aria-label={primaryLabel}
          aria-busy={isBusy || undefined}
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
          ref={caretBtnRef}
          type="button"
          disabled={disabled}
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
          ref={menuRef}
          role="menu"
          aria-label="Agent 操作菜单"
          className={`agent-prompt-action__menu agent-prompt-action__menu--${alignClass}`}
          style={{ zIndex: "var(--layer-dropdown)" }}
          onKeyDown={handleMenuKeyDown}
        >
          {otherEnabledProviders.map((provider) => (
            <button
              key={provider.providerId}
              type="button"
              role="menuitem"
              disabled={isBusy}
              title={isBusy ? "当前已有分析任务运行中" : undefined}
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
    </div>
  );
}

export function AgentPromptAction({
  prompt,
  label = "交给 Agent",
  resetKey,
  compact = false,
  align = "end",
  sourceKind = "email",
  meta,
  disabled = false,
  primaryButtonTestId,
  onRunStarted,
  onCopied,
  onCopyFallback,
}: AgentPromptActionProps) {
  const ctx = useAgentHandoffContext();
  if (!ctx) {
    return (
      <StandaloneClipboardAction
        prompt={prompt}
        label={label}
        resetKey={resetKey}
        compact={compact}
        align={align}
        sourceKind={sourceKind}
        meta={meta}
        disabled={disabled}
        primaryButtonTestId={primaryButtonTestId}
        onCopied={onCopied}
        onCopyFallback={onCopyFallback}
      />
    );
  }
  return (
    <ConnectedAgentPromptAction
      ctx={ctx}
      prompt={prompt}
      label={label}
      resetKey={resetKey}
      compact={compact}
      align={align}
      sourceKind={sourceKind}
      meta={meta}
      disabled={disabled}
      primaryButtonTestId={primaryButtonTestId}
      onRunStarted={onRunStarted}
      onCopied={onCopied}
      onCopyFallback={onCopyFallback}
    />
  );
}
