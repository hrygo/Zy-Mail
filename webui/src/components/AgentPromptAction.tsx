import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  handoffAgentPrompt,
  type AgentHandoffMeta,
  type AgentHandoffSourceKind,
} from "../agent-handoff";
import {
  isDshChatBridgeReady,
  subscribeDshChatBridgeReady,
} from "../embed-mode";

export type AgentPromptActionProps = {
  prompt: string;
  label?: string;
  resetKey: string | number;
  compact?: boolean;
  sourceKind?: AgentHandoffSourceKind;
  meta?: AgentHandoffMeta;
};

export function AgentPromptAction({
  prompt,
  label = "交给 Agent",
  resetKey,
  compact = false,
  sourceKind = "email",
  meta,
}: AgentPromptActionProps) {
  const [delivery, setDelivery] = useState<"idle" | "copied" | "draft" | "cancelled">("idle");
  const [error, setError] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGeneration = useRef(0);
  const bridgeReady = useSyncExternalStore(
    subscribeDshChatBridgeReady,
    isDshChatBridgeReady,
    () => false,
  );

  useEffect(() => {
    copyGeneration.current += 1;
    if (copyTimer.current) clearTimeout(copyTimer.current);
    setDelivery("idle");
    setError(false);
  }, [resetKey, prompt]);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const copyPrompt = async () => {
    const generation = ++copyGeneration.current;
    if (copyTimer.current) clearTimeout(copyTimer.current);
    setDelivery("idle");
    setError(false);
    try {
      if (bridgeReady) {
        const result = await handoffAgentPrompt({
          sourceKind,
          prompt,
          meta,
        });
        if (generation !== copyGeneration.current) return;
        if (result.delivery === "draft") {
          setDelivery("draft");
          copyTimer.current = setTimeout(() => setDelivery("idle"), 2200);
          return;
        }
        if (result.delivery === "clipboard") {
          setDelivery("copied");
          copyTimer.current = setTimeout(() => setDelivery("idle"), 2200);
          return;
        }
        if (result.delivery === "cancelled") {
          setDelivery("cancelled");
          copyTimer.current = setTimeout(() => setDelivery("idle"), 2200);
          return;
        }
        setError(true);
        return;
      }

      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(prompt);
      if (generation !== copyGeneration.current) return;
      setDelivery("copied");
      copyTimer.current = setTimeout(() => setDelivery("idle"), 2200);
    } catch {
      if (generation !== copyGeneration.current) return;
      setError(true);
    }
  };

  const isSuccess = delivery === "copied" || delivery === "draft";
  const controlHeight = compact ? "var(--button-height-xs)" : "var(--button-height-sm)";
  const fontSize = compact ? "var(--font-xs)" : "var(--font-sm)";

  return (
    <div style={{ position: "relative", display: "inline-flex", flexDirection: "column", alignItems: "flex-end", maxWidth: "100%" }}>
      <button
        type="button"
        onClick={() => void copyPrompt()}
        aria-label={label}
        className="btn btn-sm"
        style={{
          position: "relative",
          height: controlHeight,
          minHeight: controlHeight,
          padding: compact ? "0 var(--space-2)" : "0 var(--space-3)",
          borderRadius: compact ? "var(--radius-sm)" : "var(--radius-md)",
          border: `var(--border-width, 1px) solid ${isSuccess ? "var(--action-agent-copied-border)" : "var(--action-agent-border)"}`,
          background: isSuccess ? "var(--status-success-fg)" : "var(--gradient-agent-action)",
          color: "var(--action-primary-fg)",
          fontSize,
          lineHeight: "var(--leading-none)",
          fontWeight: "var(--weight-semibold)",
          cursor: "pointer",
          boxShadow: "var(--shadow-agent-action)",
          whiteSpace: "nowrap",
        }}
      >
        <span
          data-copy-label
          aria-hidden={isSuccess}
          style={{ display: "inline-flex", alignItems: "center", visibility: isSuccess ? "hidden" : "visible" }}
        >
          <span aria-hidden="true" style={{ marginRight: 4 }}>✦</span>
          {label}
        </span>
        {isSuccess && (
          <span
            data-copy-success
            aria-hidden="true"
            style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}
          >
            {delivery === "draft" ? "✓ 已填入对话" : "✓ 已复制"}
          </span>
        )}
      </button>

      <div
        aria-live="polite"
        style={{
          position: "absolute",
          zIndex: 30,
          top: `calc(${controlHeight} + var(--space-1))`,
          right: 0,
          pointerEvents: "none",
          whiteSpace: "nowrap",
        }}
      >
        {delivery === "draft" && (
          <span style={{ display: "block", padding: "4px 8px", border: "1px solid var(--status-success-border)", borderRadius: "var(--radius-md)", background: "var(--status-success-bg)", color: "var(--status-success-fg)", boxShadow: "var(--shadow-status-tooltip)", fontSize: "var(--font-xs)", fontWeight: "var(--weight-semibold)" }}>
            已填入对话草稿，请审阅后发送
          </span>
        )}
        {delivery === "copied" && (
          <span style={{ display: "block", padding: "4px 8px", border: "1px solid var(--status-success-border)", borderRadius: "var(--radius-md)", background: "var(--status-success-bg)", color: "var(--status-success-fg)", boxShadow: "var(--shadow-status-tooltip)", fontSize: "var(--font-xs)", fontWeight: "var(--weight-semibold)" }}>
            已复制，可直接粘贴给 Agent
          </span>
        )}
        {delivery === "cancelled" && (
          <span style={{ display: "block", padding: "4px 8px", border: "1px solid var(--status-warning-border)", borderRadius: "var(--radius-md)", background: "var(--status-warning-bg)", color: "var(--status-warning-fg)", boxShadow: "var(--shadow-status-tooltip)", fontSize: "var(--font-xs)", fontWeight: "var(--weight-semibold)" }}>
            已取消填入
          </span>
        )}
        {error && (
          <span style={{ display: "block", padding: "4px 8px", border: "1px solid var(--status-warning-border)", borderRadius: "var(--radius-md)", background: "var(--status-warning-bg)", color: "var(--status-warning-fg)", boxShadow: "var(--shadow-status-tooltip)", fontSize: "var(--font-xs)", fontWeight: "var(--weight-semibold)" }}>
            {bridgeReady ? "填入失败，请重试" : "复制失败，请重试"}
          </span>
        )}
      </div>
    </div>
  );
}
