import React from "react";

export function PriorityBadge({ level }: { level?: string }) {
  if (!level) return null;
  const upper = level.toUpperCase();
  const cls = upper === "P0" ? "badge-p0" : upper === "P1" ? "badge-p1" : "badge-p2";
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold tracking-wide ${cls}`}
      style={{
        padding: "2px 8px",
        borderRadius: "var(--radius-sm)",
        fontSize: "var(--font-xs)",
        fontWeight: "var(--weight-bold)",
        letterSpacing: "var(--tracking-wider)",
        textTransform: "uppercase",
        display: "inline-flex",
        alignItems: "center",
      }}
    >
      {upper}
    </span>
  );
}

export function DirectionBadge({ direction }: { direction?: string }) {
  const isInbox = direction === "inbound";
  return (
    <span
      style={{
        padding: "2px 8px",
        borderRadius: "var(--radius-sm)",
        fontSize: "var(--font-xs)",
        fontWeight: "var(--weight-semibold)",
        background: isInbox ? "var(--status-success-bg)" : "var(--surface-recipient-cc)",
        color: isInbox ? "var(--status-success-fg)" : "var(--text-recipient-cc)",
        border: `1px solid ${isInbox ? "var(--status-success-border)" : "var(--color-purple-300)"}`,
        display: "inline-flex",
        alignItems: "center",
      }}
    >
      {isInbox ? "收件" : "发件"}
    </span>
  );
}
