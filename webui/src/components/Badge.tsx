import React from "react";
import { formatPriorityLabel, normalizePriorityCode } from "../utils/priority-labels";

export function PriorityBadge({ level }: { level?: string }) {
  if (!level) return null;
  const upper = normalizePriorityCode(level);
  const label = formatPriorityLabel(upper);
  const cls = upper === "P0" ? "badge-p0" : upper === "P1" ? "badge-p1" : "badge-p2";
  return (
    <span
      data-priority-level={upper}
      className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold tracking-wide ${cls}`}
      style={{
        padding: "2px 8px",
        borderRadius: "var(--radius-sm)",
        fontSize: "var(--font-xs)",
        fontWeight: "var(--weight-bold)",
        letterSpacing: "var(--tracking-wide)",
        display: "inline-flex",
        alignItems: "center",
      }}
    >
      {label}
    </span>
  );
}
