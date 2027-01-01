import type { HTMLAttributes, ReactNode } from "react";
import type { StatusTone } from "./StatusBadge";

export interface CalloutProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  tone?: StatusTone;
  title?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  live?: "off" | "polite" | "assertive";
  compact?: boolean;
  children?: ReactNode;
}

/**
 * Unified inline notice / callout card for info, warning, success, danger, and neutral messages.
 */
export function Callout({
  tone = "info",
  title,
  icon,
  action,
  live = "off",
  compact = false,
  className,
  children,
  ...props
}: CalloutProps) {
  const classes = [
    "zy-callout",
    `zy-callout--${tone}`,
    compact ? "zy-callout--compact" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const role = props.role ?? (live === "assertive" ? "alert" : live === "polite" ? "status" : undefined);
  // ARIA 1.2 gives role="alert" and role="status" implicit aria-live values; omit redundant attrs.
  const ariaLive = props["aria-live"] ?? (role === "alert" || role === "status" || live === "off" ? undefined : live);

  return (
    <div {...props} className={classes} role={role} aria-live={ariaLive} data-tone={tone}>
      {icon ? (
        <span className="zy-callout__icon" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <div className="zy-callout__body">
        {title ? <strong className="zy-callout__title">{title}</strong> : null}
        {children ? <div className="zy-callout__content">{children}</div> : null}
      </div>
      {action ? <div className="zy-callout__action">{action}</div> : null}
    </div>
  );
}
