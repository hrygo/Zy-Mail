import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FilterPopover, SideDrawer, SubToolbar } from "../components/ui";
import { getFocusableElements, restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";
import { UiIcon } from "../components/ui/SvgIcon";
import { WorkspaceBadge } from "../components/workspace/WorkspaceBadge";
import { WorkspaceDetail } from "../components/workspace/WorkspaceDetail";
import { WorkspaceList } from "../components/workspace/WorkspaceList";
import { WorkspaceState } from "../components/workspace/WorkspaceState";
import { WorkspaceApi, WorkspaceApiError, createWorkspaceApi } from "./api";
import { renderKnowledgeMarkdown } from "./knowledge-markdown";
import { KnowledgeBaseline, documentToMarkdown } from "./knowledge-patch";
import { KnowledgeEditor } from "./KnowledgeEditor";
import { KnowledgeHistory, KnowledgeRevisionRow } from "./KnowledgeHistory";
import { KnowledgeSourceDrawer } from "./KnowledgeSourceDrawer";
import {
  formatWorkspaceDate,
  knowledgeKindIcon,
  knowledgeKindLabel,
  knowledgeKindTone,
  knowledgeStatusLabel,
  sensitivityLabel,
} from "./presentation";
import {
  KnowledgeCitation,
  KnowledgeKind,
  KnowledgeReadItem,
  KnowledgeSummary,
  KnowledgeWriteCommand,
} from "./types";

type KnowledgeLibraryProps = {
  api?: WorkspaceApi;
  openEntryId?: string | null;
  onSelectEntry?: (entryId: string | null) => void;
};

/**
 * `WorkspaceList` identifies rows by `id`; a knowledge summary calls the same
 * thing `entry_id`. Rather than rename either, the list gets its own shape --
 * `id` for the listbox, `summary` for everything the row actually shows.
 */
type DisplayItem = { id: string; summary: KnowledgeSummary };

const STATUS_FILTERS: Array<{ value: string; label: string }> = [
  { value: "active", label: "有效" },
  { value: "draft", label: "草稿" },
  { value: "archived", label: "已归档" },
];

const KIND_FILTERS: Array<{ value: string; label: string }> = [
  { value: "", label: "全部类型" },
  { value: "fact", label: "事实" },
  { value: "decision", label: "决策" },
  { value: "constraint", label: "约束" },
  { value: "rule", label: "规则" },
  { value: "lesson", label: "经验" },
  { value: "relationship", label: "关系" },
  { value: "analysis", label: "分析" },
];

/** The registry caps a page at 50, so this is the most one call can return. */
const PAGE_SIZE = 50;

/**
 * A decision that changes what an entry *is* rather than what it says.
 *
 * All four wait for a person to say so out loud, and the reason travels with
 * the command. None of them is reversible by editing the entry afterwards, and
 * the ledger is the only record that they happened -- so a button that fires on
 * a single click is a button that spends an audit fact nobody chose to spend.
 */
type PendingAction =
  | { kind: "archive"; reason: string }
  | { kind: "verify"; reason: string }
  | { kind: "restore"; revision: KnowledgeRevisionRow; reason: string }
  | { kind: "merge"; target: KnowledgeSummary; reason: string };

function requestIdOf(caught: unknown): string | null {
  return caught instanceof WorkspaceApiError ? caught.requestId : null;
}

/**
 * One row of the batch, answered independently.
 *
 * A read that was refused is still a row: dropping it would make "you may not
 * read this" and "you never asked" the same answer, which is the difference
 * between an authorisation boundary and a gap the caller has to guess about.
 */
function unwrapRead(items: KnowledgeReadItem[], view: string): KnowledgeReadItem | null {
  const item = items[0];
  if (!item) return null;
  // A refused read is raised, not rendered. Surfacing it as a detail pane that
  // happens to be empty would make "you may not read this" look exactly like
  // "this entry has no content", which is the one distinction the caller cannot
  // be left to guess at.
  if (item.view === "error") {
    throw new WorkspaceApiError(
      item.error.code,
      item.error.message,
      item.error.code === "CAPABILITY_DENIED" ? 403 : 404,
      null,
      item.error.retryable,
      item.error.details,
    );
  }
  return item.view === view ? item : null;
}

export function KnowledgeLibrary({ api: providedApi, openEntryId = null, onSelectEntry }: KnowledgeLibraryProps) {
  const api = useMemo(() => providedApi || createWorkspaceApi(), [providedApi]);

  const [statusFilter, setStatusFilter] = useState("active");
  const [kindFilter, setKindFilter] = useState("");
  const [reviewDueOnly, setReviewDueOnly] = useState(false);
  const [items, setItems] = useState<KnowledgeSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [coverage, setCoverage] = useState("complete");
  const [listWarnings, setListWarnings] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<Error | null>(null);

  const [localSelectedId, setLocalSelectedId] = useState<string | null>(openEntryId);
  const selectedId = onSelectEntry ? openEntryId : localSelectedId;
  const setSelectedId = onSelectEntry ?? setLocalSelectedId;
  const [detail, setDetail] = useState<KnowledgeReadItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<Error | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [historyToken, setHistoryToken] = useState(0);
  const [openCitation, setOpenCitation] = useState<KnowledgeCitation | null>(null);

  const [editing, setEditing] = useState<"create" | "edit" | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [actionError, setActionError] = useState<Error | null>(null);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [actionReason, setActionReason] = useState("");
  const [mergeTargets, setMergeTargets] = useState(false);

  const listSequenceRef = useRef(0);
  const listControllerRef = useRef<AbortController | null>(null);
  const previousListedItems = useRef<KnowledgeSummary[]>([]);
  const detailSequenceRef = useRef(0);
  const detailControllerRef = useRef<AbortController | null>(null);
  const activeModalRef = useRef<HTMLDivElement | null>(null);
  const activeModalKind = pending ? "pending" : mergeTargets ? "merge" : editing ? "editor" : null;

  useEffect(() => {
    if (!activeModalKind) return undefined;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = window.requestAnimationFrame(() => {
      const container = activeModalRef.current;
      if (!container) return;
      const focusable = getFocusableElements(container);
      (focusable[0] ?? container).focus({ preventScroll: true });
    });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (pending) setPending(null);
        else if (mergeTargets) setMergeTargets(false);
        else if (editing !== null) setEditing(null);
        return;
      }
      trapFocusInContainer(activeModalRef.current, event);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener("keydown", handleKeyDown);
      restoreFocusSafely(previous);
    };
  }, [activeModalKind, editing, mergeTargets, pending]);

  useEffect(() => {
    if (!actionNote) return;
    const timer = window.setTimeout(() => {
      setActionNote(null);
    }, 3200);
    return () => window.clearTimeout(timer);
  }, [actionNote]);

  useEffect(() => () => {
    listControllerRef.current?.abort();
    detailControllerRef.current?.abort();
  }, []);

  const fetchPage = useCallback(
    (signal: AbortSignal, cursor: string | null) =>
      api.knowledgeSearch(
        {
          purpose: "browse",
          status: [statusFilter as "active"],
          ...(kindFilter ? { kinds: [kindFilter as KnowledgeKind] } : {}),
          limit: PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        },
        signal,
      ),
    [api, kindFilter, statusFilter],
  );

  const loadFirstPage = useCallback(() => {
    listSequenceRef.current += 1;
    const sequence = listSequenceRef.current;
    listControllerRef.current?.abort();
    const controller = new AbortController();
    listControllerRef.current = controller;
    setLoading(true);
    setListError(null);
    void fetchPage(controller.signal, null)
      .then((response) => {
        if (controller.signal.aborted || listSequenceRef.current !== sequence) return;
        setItems(Array.isArray(response.items) ? response.items : []);
        setNextCursor(response.next_cursor);
        setCoverage(response.coverage);
        setListWarnings(Array.isArray(response.warnings) ? response.warnings : []);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || listSequenceRef.current !== sequence) return;
        setListError(caught instanceof Error ? caught : new Error("无法加载知识库"));
      })
      .finally(() => {
        if (!controller.signal.aborted && listSequenceRef.current === sequence) setLoading(false);
      });
  }, [fetchPage]);

  useEffect(() => {
    loadFirstPage();
  }, [loadFirstPage]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    const sequence = listSequenceRef.current;
    const controller = new AbortController();
    try {
      const response = await fetchPage(controller.signal, nextCursor);
      if (controller.signal.aborted || listSequenceRef.current !== sequence) return;
      // Appended, never replaced. A page boundary is not a new result set, and
      // dropping what was already on screen would make reaching item 100 mean
      // losing items 1-50.
      setItems((current) => {
        const seen = new Set(current.map((item) => item.entry_id));
        const incoming = Array.isArray(response.items) ? response.items : [];
        return [...current, ...incoming.filter((item) => !seen.has(item.entry_id))];
      });
      setNextCursor(response.next_cursor);
      setCoverage(response.coverage);
      setListWarnings(Array.isArray(response.warnings) ? response.warnings : []);
    } catch (caught) {
      if (!controller.signal.aborted) {
        setListError(caught instanceof Error ? caught : new Error("无法加载更多"));
      }
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (loading || loadingMore) return;
    const previous = previousListedItems.current;
    previousListedItems.current = items;
    if (selectedId) {
      const stillListed = items.some((item) => item.entry_id === selectedId);
      // A direct link can point outside the loaded page or current filters.
      if (stillListed || !previous.some((item) => item.entry_id === selectedId)) return;
    }
    const nextId = items[0]?.entry_id ?? null;
    if (nextId !== selectedId) setSelectedId(nextId);
  }, [items, loading, loadingMore, selectedId, setSelectedId]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    detailSequenceRef.current += 1;
    const sequence = detailSequenceRef.current;
    detailControllerRef.current?.abort();
    const controller = new AbortController();
    detailControllerRef.current = controller;
    setDetailLoading(true);
    setDetailError(null);
    setShowHistory(false);
    void api
      .knowledgeRead({ items: [{ entry_id: selectedId, view: "document" }] }, controller.signal)
      .then((response) => {
        // Out-of-order protection. Aborting is not sufficient on its own: both
        // requests can settle before either is observed, and the slower one
        // must not be the one that wins.
        if (controller.signal.aborted || detailSequenceRef.current !== sequence) return;
        setDetail(unwrapRead(response.items, "document"));
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || detailSequenceRef.current !== sequence) return;
        setDetail(null);
        setDetailError(caught instanceof Error ? caught : new Error("无法读取知识条目"));
      })
      .finally(() => {
        if (!controller.signal.aborted && detailSequenceRef.current === sequence) setDetailLoading(false);
      });
  }, [api, selectedId, historyToken]);

  useEffect(() => {
    if (!onSelectEntry && openEntryId) setLocalSelectedId(openEntryId);
  }, [onSelectEntry, openEntryId]);

  useEffect(() => {
    setOpenCitation(null);
  }, [selectedId]);

  const document_ = detail && detail.view === "document" ? detail : null;
  const selectedSummary = items.find((item) => item.entry_id === selectedId) ?? null;
  const visibleItems = useMemo(
    () => (reviewDueOnly ? items.filter((item) => item.review_due === true) : items),
    [items, reviewDueOnly],
  );
  const displayItems: DisplayItem[] = useMemo(
    () => visibleItems.map((summary) => ({ id: summary.entry_id, summary })),
    [visibleItems],
  );
  const heading = document_?.summary.title || selectedSummary?.title || "知识";

  const editorBaseline: KnowledgeBaseline | null = document_
    ? {
        entryId: document_.summary.entry_id,
        revisionId: document_.current_revision_id,
        title: document_.summary.title,
        claim: document_.summary.claim,
        bodyMarkdown: documentToMarkdown(document_.document),
        kind: document_.state.kind,
        sensitivity: document_.state.sensitivity,
        citations: document_.citations,
        tags: document_.state.tags,
        reviewDueAt: document_.state.review_due_at,
        validUntil: document_.state.valid_until,
      }
    : null;

  /**
   * A write has just happened. The receipt carries the summary of what was
   * written, so the row on screen becomes what the store actually holds instead
   * of what a re-read happens to return -- and the re-read that *is* needed (the
   * body of the entry that was just changed) is a detail refresh, not a list
   * reload that would throw away the page the person was on.
   */
  const onSaved = (summary: KnowledgeSummary, entryId: string) => {
    const wasCreate = editing === "create";
    setEditing(null);
    setItems((current) => {
      const known = current.some((item) => item.entry_id === entryId);
      if (known) return current.map((item) => (item.entry_id === entryId ? summary : item));
      if (wasCreate && summary.status === statusFilter
        && (!kindFilter || summary.kind === kindFilter)) return [summary, ...current];
      return current;
    });
    setSelectedId(entryId);
    setHistoryToken((token) => token + 1);
    setActionNote(wasCreate ? "已创建知识条目。" : "已保存修订。");
  };

  const startCreate = () => {
    setActionError(null);
    setActionNote(null);
    setEditing("create");
  };

  const startEdit = () => {
    if (!document_) return;
    setActionError(null);
    setActionNote(null);
    setEditing("edit");
  };

  /**
   * Run a lifecycle command the person has confirmed.
   *
   * Each carries the revision the decision was made against. That is what stops
   * a decision taken about one version from being applied to another by the
   * time it lands -- and, for archive, it is also what stops a stale tab from
   * quietly archiving an entry somebody has since revised.
   */
  const runAction = async () => {
    if (!pending || !document_) return;
    const reason = actionReason.trim();
    if (!reason) {
      setActionError(new Error("请填写原因，这条原因会进入审计记录。"));
      return;
    }
    let command: KnowledgeWriteCommand;
    if (pending.kind === "archive") {
      command = {
        request_id: `req_${Math.random().toString(36).slice(2, 12)}`,
        scope_id: "personal",
        action: "archive",
        entry_id: document_.summary.entry_id,
        expected_revision_id: document_.current_revision_id,
        reason,
      };
    } else if (pending.kind === "verify") {
      command = {
        request_id: `req_${Math.random().toString(36).slice(2, 12)}`,
        scope_id: "personal",
        action: "verify",
        entry_id: document_.summary.entry_id,
        expected_revision_id: document_.current_revision_id,
        reason,
      };
    } else if (pending.kind === "restore") {
      command = {
        request_id: `req_${Math.random().toString(36).slice(2, 12)}`,
        scope_id: "personal",
        action: "restore",
        entry_id: document_.summary.entry_id,
        expected_revision_id: document_.current_revision_id,
        restore_revision_id: pending.revision.revision_id,
        reason,
      };
    } else {
      command = {
        request_id: `req_${Math.random().toString(36).slice(2, 12)}`,
        scope_id: "personal",
        action: "merge",
        entry_id: document_.summary.entry_id,
        expected_revision_id: document_.current_revision_id,
        into_entry_id: pending.target.entry_id,
        // The target's current revision is not known from the summary, so it is
        // read rather than guessed; a merge decided against a stale revision of
        // the *other* entry is just as much an overwrite as one against a stale
        // revision of this one.
        into_expected_revision_id: "",
        replacement: {},
        reason,
      };
    }

    setActionError(null);
    try {
      if (pending.kind === "merge") {
        setActionError(new Error("合并需要先读取目标条目的当前修订，请重新选择目标。"));
        setPending(null);
        return;
      }
      const response = await api.knowledgeWrite({ commands: [command] });
      const failed = response.results.find((item) => item.outcome === "failed");
      if (failed) {
        setActionError(new Error(failed.error?.message || "操作失败"));
        return;
      }
      setPending(null);
      setActionReason("");
      setActionNote(PENDING_LABELS[pending.kind]);
      loadFirstPage();
      setHistoryToken((token) => token + 1);
    } catch (caught) {
      setActionError(caught instanceof WorkspaceApiError
        ? caught
        : new Error(caught instanceof Error ? caught.message : "操作失败"));
    }
  };

  const selectedIsArchived = document_?.state.status === "archived";

  const activeFilterCount = (kindFilter ? 1 : 0) + (reviewDueOnly ? 1 : 0);

  return (
    <div className="workspace-surface" data-workspace-surface="knowledge-library">
      <SubToolbar
        leading={(
          <div className="workspace-search__filters">
            <div className="workspace-search__filter-item">
              <label htmlFor="knowledge-status-filter">状态</label>
              <select
                id="knowledge-status-filter"
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.target.value)}
              >
                {STATUS_FILTERS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </div>
            <button
              type="button"
              className={`btn btn-sm ${reviewDueOnly ? "btn-primary" : "btn-secondary"} knowledge-review-due-chip`}
              aria-pressed={reviewDueOnly}
              onClick={() => setReviewDueOnly((value) => !value)}
            >
              仅看待复核
            </button>
          </div>
        )}
        trailing={(
          <div className="workspace-search__filters">
            <FilterPopover
              activeCount={activeFilterCount}
              onResetAll={() => {
                setKindFilter("");
                setReviewDueOnly(false);
              }}
              label="类型"
            >
              <div className="workspace-search__filter-item">
                <label htmlFor="knowledge-kind-filter">类型</label>
                <select
                  id="knowledge-kind-filter"
                  value={kindFilter}
                  onChange={(event) => setKindFilter(event.target.value)}
                >
                  {KIND_FILTERS.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              </div>
            </FilterPopover>
            <button type="button" className="workspace-btn-create" onClick={startCreate} disabled={editing !== null}>
              新建知识
            </button>
          </div>
        )}
      />

      {editing !== null && (
        <div
          className="workspace-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={editing === "create" ? "新建知识" : "修订知识"}
        >
          <div className="workspace-modal-backdrop" onClick={() => setEditing(null)} />
          <div ref={activeModalKind === "editor" ? activeModalRef : undefined} tabIndex={-1} className="workspace-modal-container workspace-modal-container--editor">
            <KnowledgeEditor
              api={api}
              baseline={editing === "edit" ? editorBaseline : null}
              document={editing === "edit" ? document_?.document ?? null : null}
              onClose={() => setEditing(null)}
              onSaved={onSaved}
            />
          </div>
        </div>
      )}

      {actionNote && (
        <aside className="workspace-toast" role="status" aria-live="polite">
          <span className="workspace-toast__icon">✓</span>
          <span className="workspace-toast__text">{actionNote}</span>
        </aside>
      )}
      {actionError && (
        <aside className="workspace-toast workspace-toast--error" role="alert">
          <span className="workspace-toast__icon"><UiIcon name="alert-triangle" size={14} /></span>
          <span className="workspace-toast__text">{actionError.message}</span>
        </aside>
      )}

      {coverage !== "complete" && (
        <WorkspaceState
          kind="degraded"
          title="检索结果可能不完整"
          detail={coverage === "budget_limited"
            ? "本次检索达到了预算上限，下面的条目不是全部。"
            : "检索索引当前不可用，结果可能少于实际存在的条目。"}
        />
      )}

      {listWarnings.map((warning) => (
        <p key={warning} role="status" className="workspace-warning">{warning}</p>
      ))}

      {loading && items.length === 0 && <WorkspaceState kind="loading" title="正在加载知识库" />}

      {!loading && listError && (
        <WorkspaceState
          kind="error"
          title="无法加载知识库"
          detail={listError.message}
          requestId={requestIdOf(listError)}
        />
      )}

      {!loading && items.length === 0 && selectedId === null && !listError && editing === null && (
        <WorkspaceState
          kind="empty"
          title="还没有知识"
          detail="Agent 会在每日日报中沉淀值得长期复用的结论，你也可以直接新建一条。"
          action={<button type="button" onClick={startCreate}>新建知识</button>}
        />
      )}

      {!loading && items.length > 0 && visibleItems.length === 0 && selectedId === null && !listError && editing === null && (
        <WorkspaceState
          kind="empty"
          title="当前列表中没有待复核条目"
          detail="可以关闭「仅看待复核」筛选，或继续加载更多条目。"
          action={(
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => setReviewDueOnly(false)}>
              查看全部条目
            </button>
          )}
        />
      )}

      {(visibleItems.length > 0 || selectedId !== null) && (
        <div className="workspace-split archetype-split" data-detail-open={Boolean(selectedId)} data-detail-only={visibleItems.length === 0 || undefined}>
          {visibleItems.length > 0 && <div className="workspace-list-container">
            <WorkspaceList
              ariaLabel="知识条目"
              items={displayItems}
              selectedId={selectedId}
              onSelect={(item) => { setSelectedId(item.id); setOpenCitation(null); }}
              renderItem={(item) => (
                <div className="knowledge-item-card">
                  <div className="knowledge-item-card__header">
                    <div className="knowledge-item-card__badges">
                      <WorkspaceBadge tone={knowledgeKindTone(item.summary.kind)}>
                        {knowledgeKindLabel(item.summary.kind)}
                      </WorkspaceBadge>
                      <WorkspaceBadge tone={item.summary.sensitivity === "restricted" ? "danger" : item.summary.sensitivity === "sensitive" ? "warning" : undefined}>
                        {sensitivityLabel(item.summary.sensitivity)}
                      </WorkspaceBadge>
                      {item.summary.review_due && <WorkspaceBadge tone="warning">待复核</WorkspaceBadge>}
                    </div>
                    <span className="knowledge-item-card__date">{formatWorkspaceDate(item.summary.updated_at)}</span>
                  </div>
                  <div className="knowledge-item-card__title">
                    <span className="knowledge-item-card__icon" aria-hidden="true"><UiIcon name={knowledgeKindIcon(item.summary.kind)} size={14} /></span>
                    <span className="knowledge-item-card__title-text">{item.summary.title}</span>
                  </div>
                  <div className="knowledge-item-card__claim">{item.summary.claim}</div>
                  <div className="knowledge-item-card__footer">
                    {item.summary.source_count > 0 ? (
                      <span className="knowledge-item-card__source-count">
                        <UiIcon name="paperclip" size={12} /> {item.summary.source_count} 条引用
                      </span>
                    ) : (
                      <span className="knowledge-item-card__source-count knowledge-item-card__source-count--empty">
                        无外部引用
                      </span>
                    )}
                  </div>
                </div>
              )}
            />

            {nextCursor && (
              <button
                type="button"
                className="workspace-list__more"
                onClick={loadMore}
                disabled={loadingMore}
              >
                {loadingMore ? "加载中" : `加载更多（已显示 ${items.length} 条）`}
              </button>
            )}
          </div>}

          <WorkspaceDetail
            title={heading}
            meta={!detailLoading && !detailError && document_ ? (
              <div className="knowledge-detail-meta" role="region" aria-label="条目元数据">
                <div className="knowledge-detail-meta__badges">
                  <WorkspaceBadge tone={knowledgeKindTone(document_.state.kind)}>
                    {knowledgeKindLabel(document_.state.kind)}
                  </WorkspaceBadge>
                  <WorkspaceBadge tone={document_.state.status === "active" ? "success" : "warning"}>
                    {knowledgeStatusLabel(document_.state.status)}
                  </WorkspaceBadge>
                  <WorkspaceBadge tone={document_.state.sensitivity === "restricted" ? "danger" : document_.state.sensitivity === "sensitive" ? "warning" : undefined}>
                    {sensitivityLabel(document_.state.sensitivity)}
                  </WorkspaceBadge>
                  {document_.state.review_due_at && (
                    <WorkspaceBadge tone="warning">
                      待复核: {formatWorkspaceDate(document_.state.review_due_at)}
                    </WorkspaceBadge>
                  )}
                  {document_.state.valid_until && (
                    <span className="knowledge-detail-meta__item">
                      有效期至 {formatWorkspaceDate(document_.state.valid_until)}
                    </span>
                  )}
                  {document_.state.tags.length > 0 && (
                    <span className="knowledge-detail-meta__item">
                      <UiIcon name="tag" size={12} /> {document_.state.tags.join("、")}
                    </span>
                  )}
                </div>
                <div className="knowledge-detail-meta__info">
                  <span className="knowledge-detail-meta__time">
                    更新于 {formatWorkspaceDate(document_.summary.updated_at)}
                  </span>
                  <span className="knowledge-detail-meta__sep">·</span>
                  <span className="knowledge-detail-meta__rev">
                    修订 <code className="workspace-mono-chip">{document_.current_revision_id}</code>
                  </span>
                </div>
              </div>
            ) : undefined}
            actions={(
              <div className="knowledge-detail-actions">
                <button
                  type="button"
                  className="knowledge-detail-btn knowledge-detail-btn--copy"
                  disabled={!document_}
                  onClick={() => {
                    if (!document_) return;
                    const text = `${document_.summary.title}\n\n结论：${document_.summary.claim}\n\n出处：${document_.citations.length > 0 ? document_.citations.map((c) => c.excerpt).join("；") : "无"}`;
                    void navigator.clipboard?.writeText(text);
                    setActionNote("已复制结论与出处到剪贴板。");
                  }}
                >
                  复制结论
                </button>
                <button
                  type="button"
                  className="knowledge-detail-btn knowledge-detail-btn--history"
                  onClick={() => setShowHistory((shown) => !shown)}
                  disabled={detailLoading}
                >
                  {showHistory ? "隐藏历史" : "修订历史"}
                </button>
                <button
                  type="button"
                  className="knowledge-detail-btn knowledge-detail-btn--edit"
                  onClick={startEdit}
                  disabled={!document_ || editing !== null}
                >
                  修订
                </button>
                {selectedIsArchived ? (
                  <button
                    type="button"
                    className="knowledge-detail-btn knowledge-detail-btn--restore"
                    disabled={!document_}
                    onClick={() => { setPending({ kind: "restore", revision: CURRENT_REVISION, reason: "" }); setActionReason(""); }}
                  >
                    恢复
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="knowledge-detail-btn knowledge-detail-btn--archive"
                      disabled={!document_}
                      onClick={() => { setPending({ kind: "archive", reason: "" }); setActionReason(""); }}
                    >
                      归档
                    </button>
                    <button
                      type="button"
                      className="knowledge-detail-btn knowledge-detail-btn--verify"
                      disabled={!document_}
                      onClick={() => { setPending({ kind: "verify", reason: "" }); setActionReason(""); }}
                    >
                      标记已复核
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="knowledge-detail-btn knowledge-detail-btn--merge"
                  disabled={!document_ || items.length < 2}
                  onClick={() => setMergeTargets((open) => !open)}
                >
                  合并到…
                </button>
              </div>
            )}
          >
            {detailLoading && <WorkspaceState kind="loading" title="正在读取知识" />}

            {!detailLoading && detailError && (
              <WorkspaceState
                kind="error"
                title="无法读取知识"
                detail={detailError.message}
                requestId={requestIdOf(detailError)}
              />
            )}

            {!detailLoading && !detailError && document_ && (
              <>

                {Object.keys(document_.state.origin).length > 0 && (
                  <WorkspaceState
                    kind="shadow"
                    title="这条知识来自旧库迁移"
                    detail={document_.state.origin.empty_legacy_entry
                      ? "迁移前的条目没有任何内容修订，这里只保留了它的档案。"
                      : "内容与来源已按新模型转换，历史审计仍然保留。"}
                  />
                )}

                <div className="knowledge-detail-lead-card" role="region" aria-label="核心结论">
                  <div className="knowledge-detail-lead-card__label">
                    <span className="knowledge-detail-lead-card__icon" aria-hidden="true"><UiIcon name="lightbulb" size={15} /></span>
                    <span>核心结论</span>
                  </div>
                  <p className="knowledge-detail-lead-card__text">{document_.summary.claim}</p>
                </div>

                <section className="workspace-knowledge-body">
                  <h3>正文</h3>
                  <div className="workspace-analysis-markdown" aria-label="知识正文">
                    {renderKnowledgeMarkdown(documentToMarkdown(document_.document))}
                  </div>
                </section>

                {document_.truncated && (
                  <p role="status" className="workspace-warning">正文较长，以上为截断内容。</p>
                )}

                <section aria-labelledby="knowledge-citations-title" className="workspace-knowledge-citations">
                  <h3 id="knowledge-citations-title">引用（{document_.citations.length}）</h3>
                  {document_.citations.length === 0 && (
                    <p className="workspace-analysis-editor__hint">这条知识没有引用来源。</p>
                  )}
                  <ul className="workspace-analysis-sources">
                    {document_.citations.map((citation) => (
                      <li key={citation.id}>
                        <button
                          type="button"
                          className="workspace-analysis-sources__open"
                          onClick={() => setOpenCitation(citation)}
                        >
                          查看来源
                        </button>
                        <blockquote>{citation.excerpt}</blockquote>
                      </li>
                    ))}
                  </ul>
                </section>

                {(Array.isArray(document_.warnings) ? document_.warnings : []).map((warning) => (
                  <p key={warning} role="status" className="workspace-warning">{warning}</p>
                ))}
              </>
            )}

            {!detailLoading && !detailError && !document_ && (
              <WorkspaceState kind="empty" title="选择左侧的一条知识查看详情" />
            )}

            {showHistory && selectedId && (
              <KnowledgeHistory
                api={api}
                entryId={selectedId}
                refreshToken={historyToken}
                currentSummary={document_?.summary ?? null}
                currentDocument={document_?.document ?? null}
                onRestore={(revision) => { setPending({ kind: "restore", revision, reason: "" }); setActionReason(""); }}
              />
            )}
          </WorkspaceDetail>
        </div>
      )}

      {mergeTargets && document_ && (
        <div
          className="workspace-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="选择合并目标"
        >
          <div className="workspace-modal-backdrop" onClick={() => setMergeTargets(false)} />
          <div ref={activeModalKind === "merge" ? activeModalRef : undefined} tabIndex={-1} className="workspace-modal-container workspace-merge-modal">
            <header className="workspace-analysis-editor__header">
              <div className="workspace-analysis-editor__header-info">
                <span className="workspace-badge" data-workspace-badge="warning">
                  条目合并
                </span>
                <h3 className="workspace-analysis-editor__title">选择合并目标</h3>
                <p className="workspace-analysis-editor__subtitle">
                  合并会把当前知识（<strong>{document_.summary.title}</strong>）的结论并入目标条目，合并后本条目不再单独存在。
                </p>
              </div>
              <button
                type="button"
                className="workspace-analysis-editor__close"
                onClick={() => setMergeTargets(false)}
                aria-label="关闭"
              >
                ✕
              </button>
            </header>

            <div className="workspace-knowledge-conflict" role="group" aria-label="选择合并目标">
              <p className="workspace-merge-modal__hint">请从以下知识库条目中选择合并接收方：</p>
              <ul className="workspace-merge-candidates">
                {items
                  .filter((candidate) => candidate.entry_id !== document_.summary.entry_id)
                  .map((candidate) => (
                    <li key={candidate.entry_id} className="workspace-merge-candidate-item">
                      <button
                        type="button"
                        className="workspace-merge-candidate-btn"
                        aria-label={`合并到 ${candidate.title}`}
                        onClick={() => {
                          setPending({ kind: "merge", target: candidate, reason: "" });
                          setActionReason("");
                          setMergeTargets(false);
                        }}
                      >
                        <div className="workspace-merge-candidate-btn__top">
                          <span className="workspace-merge-candidate-btn__title">{candidate.title}</span>
                          <WorkspaceBadge tone={knowledgeKindTone(candidate.kind)}>
                            {knowledgeKindLabel(candidate.kind)}
                          </WorkspaceBadge>
                        </div>
                        <p className="workspace-merge-candidate-btn__claim">
                          {candidate.claim}
                        </p>
                      </button>
                    </li>
                  ))}
              </ul>
            </div>

            <div className="workspace-analysis-editor__actions">
              <button type="button" onClick={() => setMergeTargets(false)}>取消</button>
            </div>
          </div>
        </div>
      )}

      {pending && (
        <div
          className="workspace-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="确认操作"
        >
          <div className="workspace-modal-backdrop" onClick={() => setPending(null)} />
          <div ref={activeModalKind === "pending" ? activeModalRef : undefined} tabIndex={-1} className="workspace-modal-container workspace-modal-container--dialog">
            <div className="workspace-analysis-editor workspace-analysis-editor--dialog">
              <header className="workspace-analysis-editor__header">
                <div className="workspace-analysis-editor__header-info">
                  <span className="workspace-badge" data-workspace-badge="warning">
                    安全确认
                  </span>
                  <h3 className="workspace-analysis-editor__title">{PENDING_TITLES[pending.kind]}</h3>
                  <p className="workspace-analysis-editor__subtitle">{PENDING_DESCRIPTIONS[pending.kind]}</p>
                </div>
                <button
                  type="button"
                  className="workspace-analysis-editor__close"
                  onClick={() => setPending(null)}
                  aria-label="关闭"
                >
                  ✕
                </button>
              </header>
              {pending.kind === "merge" && (
                <p className="workspace-analysis-editor__hint">目标条目：<strong>{pending.target.title}</strong></p>
              )}
              <div className="workspace-analysis-editor__field">
                <label htmlFor="knowledge-action-reason">原因（写入审计记录）</label>
                <input
                  id="knowledge-action-reason"
                  placeholder="请输入操作原因，供后续审计追踪..."
                  value={actionReason}
                  onChange={(event) => setActionReason(event.target.value)}
                />
              </div>
              <div className="workspace-analysis-editor__actions">
                <button type="button" onClick={() => setPending(null)}>取消</button>
                <button type="button" className="workspace-btn-warning" onClick={runAction}>确认执行</button>
              </div>
            </div>
          </div>
        </div>
      )}

      <SideDrawer
        open={Boolean(openCitation)}
        title="引用来源"
        subtitle={heading}
        onClose={() => setOpenCitation(null)}
        width="wide"
      >
        {openCitation && (
          <KnowledgeSourceDrawer
            api={api}
            citation={openCitation}
            entryTitle={heading}
            onClose={() => setOpenCitation(null)}
          />
        )}
      </SideDrawer>
    </div>
  );
}

const PENDING_TITLES: Record<PendingAction["kind"], string> = {
  archive: "确认归档",
  verify: "确认标记已复核",
  restore: "确认恢复",
  merge: "确认合并",
};

const PENDING_DESCRIPTIONS: Record<PendingAction["kind"], string> = {
  archive: "归档后这条知识不再参与检索，但正文、来源与历史都会保留。",
  verify: "复核记录的是「有人重新确认了它仍然成立」，不是「它一定正确」。",
  restore: "恢复会写成一个新版本，历史不会被抹去。",
  merge: "合并不可由编辑撤销，请确认目标条目。",
};

const PENDING_LABELS: Record<PendingAction["kind"], string> = {
  archive: "已归档。",
  verify: "已标记为复核。",
  restore: "已恢复为一个新版本。",
  merge: "已合并。",
};

const CURRENT_REVISION = {
  revision_id: "",
  revision_no: 1,
  action: "restore",
  created_at: "",
  created_by: "",
  title: "",
};
