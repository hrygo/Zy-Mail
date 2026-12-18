import React from "react";

type WorkspaceBadgeProps = {
  tone?: "neutral" | "info" | "success" | "warning" | "danger";
  children: React.ReactNode;
};

export function WorkspaceBadge({ tone = "neutral", children }: WorkspaceBadgeProps) {
  return <span className="workspace-badge" data-workspace-badge={tone}>{children}</span>;
}
