import React, { useEffect, useRef, useState } from "react";
import {
  handoffAgentPrompt,
  type AgentHandoffMeta,
  type AgentHandoffSourceKind,
} from "../agent-handoff";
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
  const [delivery, setDelivery] = useState<"idle" | "copied">("idle");
  const [error, setError] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGeneration = useRef(0);
  useEffect(() => {
    copyGeneration.current += 1;
    if (copyTimer.current) clearTimeout(copyTimer.current);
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

  const isSuccess = delivery === "copied";

  return (
    <div className="agent-prompt-action__wrap">
      <button
        type="button"
        onClick={() => void copyPrompt()}
        aria-label={label}
        className={`btn ${compact ? "btn-xs" : "btn-sm"} agent-prompt-action__btn${isSuccess ? " agent-prompt-action__btn--copied" : ""}`}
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
