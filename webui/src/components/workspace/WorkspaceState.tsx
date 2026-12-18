import React from "react";

type WorkspaceStateKind = "loading" | "empty" | "disabled" | "shadow" | "degraded" | "error";

type WorkspaceStateProps = {
  kind: WorkspaceStateKind;
  title: string;
  detail?: string;
  requestId?: string | null;
  action?: React.ReactNode;
};

export function WorkspaceState({ kind, title, detail, requestId, action }: WorkspaceStateProps) {
  return (
    <section
      className="workspace-state"
      data-workspace-state={kind}
      role={kind === "error" ? "alert" : "status"}
      aria-live={kind === "error" ? "assertive" : "polite"}
    >
      <h3 className="workspace-state__title">{title}</h3>
      {detail && <p className="workspace-state__detail">{detail}</p>}
      {requestId && <p className="workspace-state__request">请求编号：{requestId}</p>}
      {action}
    </section>
  );
}
