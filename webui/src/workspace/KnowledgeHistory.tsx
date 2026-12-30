import React, { useCallback, useEffect, useRef, useState } from "react";

import { WorkspaceBadge } from "../components/workspace/WorkspaceBadge";
import { WorkspaceState } from "../components/workspace/WorkspaceState";
import { WorkspaceApi, createWorkspaceApi } from "./api";
import { documentToMarkdown } from "./knowledge-patch";
import { formatWorkspaceDate } from "./presentation";
import type { KnowledgeDocument, KnowledgeSummary } from "./types";

export type KnowledgeRevisionRow = {
  revision_id: string;
  revision_no: number;
  action: string;
  created_at: string;
  created_by: string;
  title: string;
};

type RevisionSnapshot = {
  title: string;
  claim: string;
  body: string;
};

type DiffLine = {
  kind: "same" | "added" | "removed";
  text: string;
};

type KnowledgeHistoryProps = {
  api?: WorkspaceApi;
  entryId: string;
  /** Bumped by the parent after a write, so a list that was already open shows the new revision. */
  refreshToken?: number;
  currentSummary?: KnowledgeSummary | null;
  currentDocument?: KnowledgeDocument | null;
  currentRevisionId?: string | null;
  /** Restoring an old revision is a new version, not an undo, so it needs a decision. */
  onRestore?: (revision: KnowledgeRevisionRow) => void;
  /** Suppresses the inner heading when already hosted inside `SideDrawer`. */
  embeddedInDrawer?: boolean;
};

function revisionTone(action: string): "neutral" | "info" | "success" | "warning" {
  if (action === "archive" || action === "merge") return "warning";
  if (action === "verify") return "info";
  if (action === "create") return "success";
  return "neutral";
}

const ACTION_LABELS: Record<string, string> = {
  create: "创建",
  revise: "修订",
  archive: "归档",
  restore: "恢复",
  merge: "合并",
  verify: "复核",
};

function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText ? oldText.split("\n") : [];
  const newLines = newText ? newText.split("\n") : [];
  const m = oldLines.length;
  const n = newLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = oldLines[i] === newLines[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      result.push({ kind: "same", text: oldLines[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ kind: "removed", text: oldLines[i] });
      i += 1;
    } else {
      result.push({ kind: "added", text: newLines[j] });
      j += 1;
    }
  }
  while (i < m) {
    result.push({ kind: "removed", text: oldLines[i] });
    i += 1;
  }
  while (j < n) {
    result.push({ kind: "added", text: newLines[j] });
    j += 1;
  }
  return result;
}

/**
 * What happened to this entry, and who decided it.
 */
export function KnowledgeHistory({
  api: providedApi,
  entryId,
  refreshToken = 0,
  currentSummary = null,
  currentDocument = null,
  currentRevisionId = null,
  onRestore,
  embeddedInDrawer = false,
}: KnowledgeHistoryProps) {
  const api = providedApi || createWorkspaceApi();
  const [revisions, setRevisions] = useState<KnowledgeRevisionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [expandedRevisionId, setExpandedRevisionId] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<Record<string, RevisionSnapshot>>({});
  const [diffLoadingId, setDiffLoadingId] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const sequenceRef = useRef(0);

  const load = useCallback(async () => {
    const sequence = (sequenceRef.current += 1);
    setLoading(true);
    setError(null);
    setExpandedRevisionId(null);
    setSnapshots({});
    setDiffError(null);
    try {
      const response = await api.knowledgeRead({ items: [{ entry_id: entryId, view: "history" }] });
      if (sequenceRef.current !== sequence) return;
      const item = response.items[0];
      setRevisions(item && item.view === "history" ? item.revisions : []);
    } catch (caught) {
      if (sequenceRef.current !== sequence) return;
      setRevisions([]);
      setError(caught instanceof Error ? caught : new Error("无法读取修订历史"));
    } finally {
      if (sequenceRef.current === sequence) setLoading(false);
    }
  }, [api, entryId]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const toggleDiff = async (revision: KnowledgeRevisionRow) => {
    if (expandedRevisionId === revision.revision_id) {
      setExpandedRevisionId(null);
      return;
    }
    setExpandedRevisionId(revision.revision_id);
    setDiffError(null);
    if (snapshots[revision.revision_id]) return;

    setDiffLoadingId(revision.revision_id);
    try {
      const response = await api.knowledgeRead({
        items: [{ entry_id: entryId, revision_id: revision.revision_id, view: "document" }],
      });
      const item = response.items[0];
      if (item && item.view === "document") {
        setSnapshots((prev) => ({
          ...prev,
          [revision.revision_id]: {
            title: item.summary.title,
            claim: item.summary.claim,
            body: documentToMarkdown(item.document),
          },
        }));
      } else {
        setDiffError("无法读取该历史版本内容。");
      }
    } catch (caught) {
      setDiffError(caught instanceof Error ? caught.message : "无法读取该历史版本内容。");
    } finally {
      setDiffLoadingId((current) => (current === revision.revision_id ? null : current));
    }
  };

  if (loading && revisions.length === 0) {
    return <WorkspaceState kind="loading" title="正在读取修订历史" />;
  }
  if (error) {
    return (
      <WorkspaceState
        kind="error"
        title="无法读取修订历史"
        detail={error.message}
      />
    );
  }

  const currentBody = currentDocument ? documentToMarkdown(currentDocument) : "";

  return (
    <section
      className="workspace-knowledge-history"
      aria-labelledby={embeddedInDrawer ? undefined : "knowledge-history-title"}
      aria-label={embeddedInDrawer ? "修订历史" : undefined}
    >
      {!embeddedInDrawer && (
        <div className="workspace-knowledge-history__header">
          <h3 id="knowledge-history-title">修订历史</h3>
        </div>
      )}
      {revisions.length === 0 && (
        <p className="workspace-analysis-editor__hint">没有更早的修订。</p>
      )}
      {revisions.length > 0 && Boolean(onRestore) && (
        <p className="workspace-knowledge-history__notice" data-testid="knowledge-history-restore-notice">
          恢复历史版本将生成新版本，不直接覆写
        </p>
      )}
      <ol className="workspace-knowledge-history__list workspace-analysis-sources">
        {revisions.map((revision) => {
          const isExpanded = expandedRevisionId === revision.revision_id;
          const snapshot = snapshots[revision.revision_id];
          const bodyDiff = snapshot ? computeLineDiff(snapshot.body, currentBody) : [];
          const hasBodyChange = bodyDiff.some((line) => line.kind !== "same");

          return (
            <li key={revision.revision_id} className="workspace-knowledge-history__item">
              <div className="workspace-knowledge-history__row">
                <div className="workspace-knowledge-history__info">
                  <WorkspaceBadge tone={revisionTone(revision.action)}>
                    {ACTION_LABELS[revision.action] || revision.action}
                  </WorkspaceBadge>
                  <span className="workspace-knowledge-history__title">第 {revision.revision_no} 版 · {revision.title}</span>
                </div>
                <div className="workspace-knowledge-history__actions">
                  {currentSummary && (
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      aria-expanded={isExpanded}
                      onClick={() => void toggleDiff(revision)}
                    >
                      {isExpanded ? "收起对比" : "对比差异"}
                    </button>
                  )}
                  {onRestore && (currentRevisionId ? revision.revision_id !== currentRevisionId : true) && (
                    <button
                      type="button"
                      className="workspace-knowledge-history__restore-btn"
                      onClick={() => onRestore(revision)}
                      aria-label={`恢复第 ${revision.revision_no} 版`}
                    >
                      恢复为新版本
                    </button>
                  )}
                </div>
              </div>
              <small className="workspace-knowledge-history__meta">
                {revision.created_by} · {formatWorkspaceDate(revision.created_at)}
              </small>
              {isExpanded && (
                <div className="knowledge-history-diff" aria-label={`第 ${revision.revision_no} 版与当前版本对比`}>
                  {diffLoadingId === revision.revision_id && (
                    <p className="knowledge-history-diff__status">正在加载历史版本内容…</p>
                  )}
                  {diffError && diffLoadingId !== revision.revision_id && !snapshot && (
                    <p className="knowledge-history-diff__status" role="alert">{diffError}</p>
                  )}
                  {snapshot && currentSummary && (
                    <>
                      <div className="knowledge-history-diff__block">
                        <strong>标题</strong>
                        {snapshot.title === currentSummary.title ? (
                          <span className="knowledge-history-diff__unchanged">无变化</span>
                        ) : (
                          <div className="knowledge-history-diff__lines">
                            <div className="knowledge-history-diff__line knowledge-history-diff__line--removed">- {snapshot.title}</div>
                            <div className="knowledge-history-diff__line knowledge-history-diff__line--added">+ {currentSummary.title}</div>
                          </div>
                        )}
                      </div>
                      <div className="knowledge-history-diff__block">
                        <strong>核心结论</strong>
                        {snapshot.claim === currentSummary.claim ? (
                          <span className="knowledge-history-diff__unchanged">无变化</span>
                        ) : (
                          <div className="knowledge-history-diff__lines">
                            <div className="knowledge-history-diff__line knowledge-history-diff__line--removed">- {snapshot.claim}</div>
                            <div className="knowledge-history-diff__line knowledge-history-diff__line--added">+ {currentSummary.claim}</div>
                          </div>
                        )}
                      </div>
                      <div className="knowledge-history-diff__block">
                        <strong>正文变更</strong>
                        {!hasBodyChange ? (
                          <span className="knowledge-history-diff__unchanged">无变化</span>
                        ) : (
                          <div className="knowledge-history-diff__lines">
                            {bodyDiff.map((line, index) => (
                              <div
                                key={index}
                                className={`knowledge-history-diff__line knowledge-history-diff__line--${line.kind}`}
                              >
                                {line.kind === "added" ? `+ ${line.text}` : line.kind === "removed" ? `- ${line.text}` : `  ${line.text}`}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
