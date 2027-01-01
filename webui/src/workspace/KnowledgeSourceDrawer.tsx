import React, { useCallback, useEffect, useRef, useState } from "react";

import { WorkspaceBadge } from "../components/workspace/WorkspaceBadge";
import { WorkspaceState } from "../components/workspace/WorkspaceState";
import { WorkspaceApi, WorkspaceApiError, createWorkspaceApi } from "./api";
import { formatWorkspaceDate, sourceVerificationLabel } from "./presentation";
import { KnowledgeCitation, KnowledgeSourceVerification } from "./types";

type KnowledgeSourceDrawerProps = {
  api?: WorkspaceApi;
  citation: KnowledgeCitation | null;
  /** Shown in the header so the excerpt is not read out of context. */
  entryTitle?: string;
  onClose: () => void;
  /** Suppresses the inner header when already hosted inside `SideDrawer`. */
  embeddedInDrawer?: boolean;
};

type LoadedSource = {
  source_kind: string;
  verification: KnowledgeSourceVerification;
  display_name: string;
  text: string;
  truncated: boolean;
  next_cursor: string | null;
  warnings: string[];
};

const VERIFICATION_TONES: Record<KnowledgeSourceVerification, "success" | "info" | "warning" | "danger"> = {
  captured: "success",
  reference_verified: "info",
  unverifiable: "warning",
  missing: "danger",
};

const SOURCE_KIND_LABELS: Record<string, string> = {
  email: "邮件",
  attachment: "附件",
  file: "文件",
  derived: "派生来源",
  user_assertion: "用户陈述",
};

/**
 * How the excerpt sits inside the source.
 *
 * This is the difference between "we quoted something" and "we can show you
 * where". A `whole` citation has no position to point at and saying so is more
 * useful than rendering a line number that does not mean anything.
 */
function renderSelector(citation: KnowledgeCitation) {
  const selector = citation.selector;
  if (!selector || selector.type === "whole") {
    return <p className="knowledge-source__selector">引用了来源全文，未指定片段位置。</p>;
  }
  if (selector.type === "line_range" && selector.start_line && selector.end_line) {
    const range = selector.start_line === selector.end_line
      ? `第 ${selector.start_line} 行`
      : `第 ${selector.start_line}–${selector.end_line} 行`;
    return <p className="knowledge-source__selector">片段定位：{range}</p>;
  }
  return (
    <p className="knowledge-source__selector">
      片段定位：原文引用
      {selector.prefix ? `，前文「${selector.prefix}」` : ""}
      {selector.suffix ? `，后文「${selector.suffix}」` : ""}
    </p>
  );
}

/**
 * The source behind one citation.
 *
 * Three things this panel refuses to do, each of which would be a way of
 * telling the reader something the store cannot back up:
 *
 * - It does not render the source as anything but text. Source material is
 *   fetched from a mailbox; rendering it as markup or a link is how captured
 *   mail becomes an injection vector in the reader's own session.
 * - It does not treat an unavailable source as a failed conclusion. `missing`
 *   and `unverifiable` are reported as themselves, with the citation's excerpt
 *   still on screen, because the excerpt is the part that survives.
 * - It does not silently show a partial source as if it were whole. Truncation
 *   is stated, and the cursor to continue is offered rather than hidden.
 */
export function KnowledgeSourceDrawer({
  api: providedApi,
  citation,
  entryTitle,
  onClose,
  embeddedInDrawer = false,
}: KnowledgeSourceDrawerProps) {
  const api = providedApi || createWorkspaceApi();
  const [source, setSource] = useState<LoadedSource | null>(null);
  const [loadedAt, setLoadedAt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const sequenceRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const sourceVersionId = citation?.source_version_id ?? null;

  const load = useCallback(
    (signal: AbortSignal, cursor?: string | null) =>
      api
        .knowledgeRead(
          {
            items: [{ source_version_id: sourceVersionId as string, view: "source", ...(cursor ? { cursor } : {}) } as never],
          },
          signal,
        )
        .then((response) => {
          const item = response.items[0];
          return item && item.view === "source"
            ? {
                source_kind: item.source_kind,
                verification: item.verification,
                display_name: item.display_name,
                text: item.text,
                truncated: item.truncated,
                next_cursor: item.next_cursor,
                warnings: item.warnings,
              }
            : null;
        }),
    [api, sourceVersionId],
  );

  useEffect(() => {
    if (!sourceVersionId) return undefined;
    sequenceRef.current += 1;
    const sequence = sequenceRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError(null);
    setSource(null);
    setLoadedAt(null);
    setCopied(false);
    void load(controller.signal)
      .then((loaded) => {
        // Out-of-order protection: a slower earlier request must not overwrite
        // a newer one. Aborting is not enough on its own -- both promises can
        // settle before either is observed.
        if (controller.signal.aborted || sequenceRef.current !== sequence) return;
        setSource(loaded);
        if (loaded) setLoadedAt(new Date().toISOString());
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || sequenceRef.current !== sequence) return;
        setError(caught instanceof Error ? caught : new Error("读取来源失败"));
      })
      .finally(() => {
        if (!controller.signal.aborted && sequenceRef.current === sequence) setLoading(false);
      });
    return () => controller.abort();
  }, [load, sourceVersionId]);

  useEffect(() => () => {
    controllerRef.current?.abort();
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const loadMore = async () => {
    if (!source?.next_cursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    const controller = new AbortController();
    try {
      const next = await load(controller.signal, source.next_cursor);
      if (!next) return;
      setSource((current) =>
        current
          ? { ...next, text: `${current.text}${next.text}`, truncated: next.truncated, next_cursor: next.next_cursor }
          : next,
      );
      setLoadedAt(new Date().toISOString());
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("继续读取来源失败"));
    } finally {
      setLoadingMore(false);
    }
  };

  const requestId = error instanceof WorkspaceApiError ? error.requestId : null;

  return (
    <aside className="knowledge-source" aria-label="引用来源" aria-busy={loading}>
      {!embeddedInDrawer && (
        <header className="knowledge-source__header">
          <h3 className="knowledge-source__title">
            来源
            {entryTitle ? <small className="knowledge-source__context"> · {entryTitle}</small> : null}
          </h3>
          <button type="button" className="btn btn-sm btn-secondary" aria-label="关闭来源" title="关闭来源" onClick={onClose}>关闭来源</button>
        </header>
      )}

      {citation && (
        <section className="knowledge-source__citation">
          <blockquote className="knowledge-source__excerpt">{citation.excerpt}</blockquote>
          {renderSelector(citation)}
        </section>
      )}

      {loading && <WorkspaceState kind="loading" title="正在读取来源" />}

      {!loading && error && (
        <WorkspaceState kind="error" title="无法读取来源" detail={error.message} requestId={requestId} />
      )}

      {!loading && !error && source && (
        <>
          <dl className="workspace-definition-list knowledge-source__facts">
            <div>
              <dt>来源类型</dt>
              <dd>{SOURCE_KIND_LABELS[source.source_kind] || "其他来源"}</dd>
            </div>
            <div>
              <dt>核实状态</dt>
              <dd>
                <WorkspaceBadge tone={VERIFICATION_TONES[source.verification]}>
                  {sourceVerificationLabel(source.verification)}
                </WorkspaceBadge>
              </dd>
            </div>
            <div>
              <dt>原文标识</dt>
              <dd>{source.display_name || "（无标题）"}</dd>
            </div>
            <div>
              <dt>快照版本</dt>
              <dd>{sourceVersionId}</dd>
            </div>
            <div>
              <dt>读取时间</dt>
              <dd>{loadedAt ? formatWorkspaceDate(loadedAt) : "—"}</dd>
            </div>
          </dl>

          {source.verification === "missing" && (
            <WorkspaceState
              kind="degraded"
              title="来源正文已不可用"
              detail="上面的摘录仍然保留。结论本身不因此失效，但无法再核对它当时依据的原文。"
            />
          )}
          {source.verification === "unverifiable" && (
            <WorkspaceState
              kind="degraded"
              title="来源无法核验"
              detail="来源仍在，但没有任何指纹能证明它就是被引用时的内容。请把它当作参考，而不是依据。"
            />
          )}

          {source.text
            ? (
              <section className="knowledge-source__text">
                <div className="knowledge-source__text-header">
                  <h4>来源原文</h4>
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    onClick={() => {
                      void navigator.clipboard?.writeText(source.text);
                      setCopied(true);
                      if (copyTimerRef.current !== null) {
                        window.clearTimeout(copyTimerRef.current);
                      }
                      copyTimerRef.current = window.setTimeout(() => {
                        setCopied(false);
                        copyTimerRef.current = null;
                      }, 2000);
                    }}
                    title="复制原文"
                  >
                    {copied ? "✓ 已复制" : "复制全文"}
                  </button>
                </div>
                {/* Plain text on purpose for security. Excerpt is visually highlighted if found. */}
                <div className="knowledge-source__pre knowledge-source__lines" data-testid="knowledge-source-lines">
                  {(() => {
                    const text = source.text;
                    const excerpt = citation?.excerpt?.trim() || "";
                    const ranges: Array<[number, number]> = [];
                    if (excerpt) {
                      let from = 0;
                      while (from < text.length) {
                        const hit = text.indexOf(excerpt, from);
                        if (hit === -1) break;
                        ranges.push([hit, hit + excerpt.length]);
                        from = hit + excerpt.length;
                      }
                    }
                    const lines = text.split("\n");
                    let offset = 0;
                    return lines.map((line, lineIdx) => {
                      const lineStart = offset;
                      const lineEnd = lineStart + line.length;
                      offset = lineEnd + 1;
                      const nodes: React.ReactNode[] = [];
                      let cursor = lineStart;
                      for (let r = 0; r < ranges.length; r += 1) {
                        const [rs, re] = ranges[r];
                        if (re <= lineStart || rs >= lineEnd) continue;
                        const hs = Math.max(rs, lineStart);
                        const he = Math.min(re, lineEnd);
                        if (hs > cursor) nodes.push(text.slice(cursor, hs));
                        nodes.push(
                          <mark key={`${lineIdx}-${r}`} className="knowledge-source__highlight">
                            {text.slice(hs, he)}
                          </mark>,
                        );
                        cursor = he;
                      }
                      if (cursor < lineEnd) nodes.push(text.slice(cursor, lineEnd));
                      return (
                        <div className="knowledge-source__line" key={lineIdx}>
                          <span className="knowledge-source__lineno" aria-hidden="true">{lineIdx + 1}</span>
                          <span className="knowledge-source__line-text">{nodes.length > 0 ? nodes : "\u00a0"}</span>
                        </div>
                      );
                    });
                  })()}
                </div>
              </section>
            )
            : !loading && source.verification !== "missing" && (
              <WorkspaceState kind="empty" title="来源没有可显示的正文" />
            )}

          {source.truncated && (
            <p className="knowledge-source__truncated" role="status">
              来源较长，以上为截断内容。
            </p>
          )}
          {source.next_cursor && (
            <button
              type="button"
              className="btn btn-md btn-secondary"
              onClick={loadMore}
              disabled={loadingMore}
              aria-busy={loadingMore || undefined}
            >
              {loadingMore ? "继续读取中…" : "继续读取"}
            </button>
          )}

          {source.warnings.length > 0 && (
            <ul className="knowledge-source__warnings">
              {source.warnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          )}
        </>
      )}

      {!loading && !error && !source && citation && (
        <WorkspaceState kind="empty" title="没有可显示的来源" />
      )}
    </aside>
  );
}
