import type { ReactNode } from "react";

/** The five tones the design layer defines for state, badges and notices. */
export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";

const TONE_CLASS: Record<StatusTone, string> = {
  neutral: "zy-badge--neutral",
  info: "zy-badge--info",
  success: "zy-badge--success",
  warning: "zy-badge--warning",
  danger: "zy-badge--danger",
};

type StatusBadgeProps = {
  tone?: StatusTone;
  children: ReactNode;
  /** Short explanation shown on hover; never the only carrier of the meaning. */
  title?: string;
  className?: string;
};

/**
 * One badge for "what state is this in". Text always carries the meaning, so a
 * reader who cannot separate the tones still gets the status.
 */
export function StatusBadge({ tone = "neutral", children, title, className }: StatusBadgeProps) {
  return (
    <span
      className={`zy-badge ${TONE_CLASS[tone]}${className ? ` ${className}` : ""}`}
      title={title}
      data-tone={tone}
    >
      {children}
    </span>
  );
}
