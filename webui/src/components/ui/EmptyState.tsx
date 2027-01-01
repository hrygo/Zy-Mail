import type { HTMLAttributes, ReactNode } from "react";

export type EmptyStateVariant = "inline" | "panel" | "compact";

export interface EmptyStateProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  variant?: EmptyStateVariant;
}

/**
 * Unified empty-state presentation for lists, panes, and panels.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  variant = "panel",
  className,
  ...props
}: EmptyStateProps) {
  const classes = ["zy-empty-state", `zy-empty-state--${variant}`, className ?? ""]
    .filter(Boolean)
    .join(" ");

  return (
    <div {...props} className={classes}>
      {icon ? (
        <div className="zy-empty-state__icon" aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <div className="zy-empty-state__title">{title}</div>
      {description ? <p className="zy-empty-state__description">{description}</p> : null}
      {action ? <div className="zy-empty-state__actions">{action}</div> : null}
    </div>
  );
}
