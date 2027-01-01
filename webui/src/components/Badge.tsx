import React, { type HTMLAttributes } from "react";
import { formatPriorityLabel, normalizePriorityCode } from "../utils/priority-labels";

export interface PriorityBadgeProps extends HTMLAttributes<HTMLSpanElement> {
  level?: string;
}

export function PriorityBadge({ level, className, ...props }: PriorityBadgeProps) {
  if (!level) return null;
  const upper = normalizePriorityCode(level);
  const label = formatPriorityLabel(upper);
  const cls = upper === "P0" ? "badge-p0" : upper === "P1" ? "badge-p1" : "badge-p2";
  const classes = ["zy-priority-badge", cls, className ?? ""].filter(Boolean).join(" ");
  return (
    <span {...props} data-priority-level={upper} className={classes}>
      {label}
    </span>
  );
}
