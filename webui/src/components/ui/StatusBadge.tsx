import type { HTMLAttributes, ReactNode } from "react";

/** The five tones the design layer defines for state, badges and notices. */
export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";
export type StatusBadgeSize = "xs" | "sm" | "md";
export type StatusBadgeShape = "rounded" | "pill";

const TONE_CLASS: Record<StatusTone, string> = {
  neutral: "zy-badge--neutral",
  info: "zy-badge--info",
  success: "zy-badge--success",
  warning: "zy-badge--warning",
  danger: "zy-badge--danger",
};

export interface StatusBadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: StatusTone;
  size?: StatusBadgeSize;
  shape?: StatusBadgeShape;
  children: ReactNode;
  /** Short explanation shown on hover; never the only carrier of the meaning. */
  title?: string;
}

/**
 * One badge for "what state is this in". Text always carries the meaning, so a
 * reader who cannot separate the tones still gets the status.
 */
export function StatusBadge({
  tone = "neutral",
  size,
  shape,
  children,
  title,
  className,
  ...props
}: StatusBadgeProps) {
  const classes = [
    "zy-badge",
    TONE_CLASS[tone],
    size ? `zy-badge--${size}` : "",
    shape === "pill" ? "zy-badge--pill" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span {...props} className={classes} title={title} data-tone={tone}>
      {children}
    </span>
  );
}
