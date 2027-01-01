import React from "react";

type WorkspaceDetailProps = {
  title: string;
  onBack?: () => void;
  actions?: React.ReactNode;
  meta?: React.ReactNode;
  children: React.ReactNode;
};

export function WorkspaceDetail({ title, onBack, actions, meta, children }: WorkspaceDetailProps) {
  return (
    <article className="workspace-detail">
      <header className="workspace-detail__header">
        {onBack && <button type="button" className="btn btn-sm btn-secondary workspace-detail__back" onClick={onBack}>返回列表</button>}
        <h2 className="workspace-detail__title">{title}</h2>
        {(meta || actions) && (
          <div className="workspace-detail__toolbar">
            {meta && <div className="workspace-detail__meta">{meta}</div>}
            {actions && <div className="workspace-detail__actions">{actions}</div>}
          </div>
        )}
      </header>
      <div className="workspace-detail__body">{children}</div>
    </article>
  );
}
