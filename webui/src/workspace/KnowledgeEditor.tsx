import React, { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { WorkspaceBadge } from "../components/workspace/WorkspaceBadge";
import { WorkspaceState } from "../components/workspace/WorkspaceState";
import { LOCAL_KNOWLEDGE_SCOPE, WorkspaceApi, WorkspaceApiError, createWorkspaceApi, newWorkspaceRequestId } from "./api";
import {
  EditorDraft,
  KnowledgeBaseline,
  StableRequestId,
  buildRevisePatch,
  documentFromMarkdown,
  isUnchanged,
  normalizeDocumentForWrite,
} from "./knowledge-patch";
import { formatWorkspaceDate, knowledgeKindLabel, sensitivityLabel } from "./presentation";
import {
  KnowledgeCitation,
  KnowledgeCitationInput,
  KnowledgeDocument,
  KnowledgeKind,
  KnowledgeReadItem,
  KnowledgeSummary,
  DistributiveOmit,
  KnowledgeWriteCommand,
  Sensitivity,
} from "./types";
import { Mail } from "../types";

const SENSITIVITY_OPTIONS: Sensitivity[] = ["normal", "sensitive", "restricted"];
const SENSITIVITY_RANK: Record<Sensitivity, number> = { normal: 0, sensitive: 1, restricted: 2 };

const CREATABLE_KIND_OPTIONS: KnowledgeKind[] = [
  "fact", "decision", "constraint", "rule", "lesson", "relationship", "analysis",
];

type Conflict = {
  /** The revision this editor was opened against. */
  base: KnowledgeSummary;
  /** What is stored now, which somebody else moved. */
  theirs: KnowledgeSummary;
  theirRevisionId: string;
  theirsMarkdown: string;
  theirsCitations: KnowledgeCitation[];
};

type KnowledgeEditorProps = {
  api?: WorkspaceApi;
  /** Present when revising; absent when creating. */
  baseline?: KnowledgeBaseline | null;
  document?: KnowledgeDocument | null;
  onClose: () => void;
  onSaved: (summary: KnowledgeSummary, entryId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  /** Incremented by the host modal on backdrop/Esc close attempts while dirty. */
  discardRequestToken?: number;
};

function draftFromBaseline(baseline: KnowledgeBaseline): EditorDraft {
  return {
    title: baseline.title,
    claim: baseline.claim,
    bodyMarkdown: baseline.bodyMarkdown,
    kind: baseline.kind,
    sensitivity: baseline.sensitivity,
    keptCitationIds: baseline.citations.map((citation) => citation.id),
    addedCitations: [],
  };
}

/**
 * Editing one knowledge entry, and refusing to lose anything.
 *
 * Three failures shape this component, and none of them is "the save button did
 * nothing":
 *
 * - **A partial edit that overwrites the rest.** So the editor sends a patch
 *   built from a diff against what it was opened on. Untouched fields are not
 *   mentioned, which is not the same as being sent unchanged.
 * - **A retry that writes twice.** So the request id is minted per content and
 *   reused until the outcome is known. A dropped connection followed by a
 *   second press of save is one command, not two.
 * - **A silent overwrite.** When the entry moved underneath, the draft is kept
 *   and the difference is shown against both versions. Discarding the other
 *   side's work is a decision a person makes, not a tie that breaks by arrival
 *   order.
 */
export function KnowledgeEditor({
  api: providedApi,
  baseline,
  document,
  onClose,
  onSaved,
  onDirtyChange,
  discardRequestToken = 0,
}: KnowledgeEditorProps) {
  const api = useMemo(() => providedApi || createWorkspaceApi(), [providedApi]);
  const [draft, setDraft] = useState<EditorDraft>(() =>
    baseline ? draftFromBaseline(baseline) : {
      title: "",
      claim: "",
      bodyMarkdown: "",
      kind: "fact",
      sensitivity: "normal",
      keptCitationIds: [],
      addedCitations: [],
    },
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);

  const [pickerQuery, setPickerQuery] = useState("");
  const [pickerResults, setPickerResults] = useState<Mail[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerLoading, setPickerLoading] = useState(false);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const seenDiscardTokenRef = useRef(discardRequestToken);

  const isDirty = useMemo(() => {
    if (baseline) {
      return !isUnchanged(baseline, draft) || draft.sensitivity !== baseline.sensitivity;
    }
    return Boolean(
      draft.title.trim() ||
        draft.claim.trim() ||
        draft.bodyMarkdown.trim() ||
        draft.addedCitations.length > 0,
    );
  }, [baseline, draft]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
    if (!isDirty) setShowDiscardConfirm(false);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    if (discardRequestToken === seenDiscardTokenRef.current) return;
    seenDiscardTokenRef.current = discardRequestToken;
    if (saving) return;
    if (isDirty) setShowDiscardConfirm(true);
    else onClose();
  }, [discardRequestToken, isDirty, onClose, saving]);

  useEffect(() => {
    if (pickerOpen) {
      pickerRef.current?.scrollIntoView?.({
        block: pickerResults.length > 0 ? "end" : "nearest",
        behavior: "auto",
      });
    }
  }, [pickerOpen, pickerResults.length]);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (isDirty) setShowDiscardConfirm(true);
    else onClose();
  }, [isDirty, onClose, saving]);

  // One id per payload. `forContent` hands back the same id for the same
  // content and a new one the moment the content differs, so a retry is a
  // retry and an edit is an edit.
  const requestIds = useRef(new StableRequestId(newWorkspaceRequestId));

  const update = useCallback((next: Partial<EditorDraft>) => {
    setDraft((current) => ({ ...current, ...next }));
  }, []);

  const searchMail = async () => {
    const keyword = pickerQuery.trim();
    if (!keyword) return;
    setPickerLoading(true);
    try {
      const response = await api.mailSearch({ keyword, limit: 20 });
      setPickerResults(response.results || []);
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("无法检索邮件"));
    } finally {
      setPickerLoading(false);
    }
  };

  const attachCitation = (mail: Mail) => {
    // A row without a locator cannot become a citation, and the button is
    // disabled for it; this guard is the second line, not the first.
    if (!mail.api_mid) {
      setError(new Error("这封邮件没有可用于引用的标识，无法作为来源。"));
      return;
    }
    const citation: KnowledgeCitationInput = {
      id: `ct_add_${draft.addedCitations.length + 1}_${mail.id}`,
      excerpt: (mail.snippet || mail.subject || "").slice(0, 4000),
      source_ref: { source_kind: "email", locator: { api_mid: mail.api_mid } },
    };
    update({ addedCitations: [...draft.addedCitations, citation] });
    setPickerOpen(false);
    setPickerQuery("");
    setError(null);
  };

  /**
   * Read the current state so a conflict can be shown as a difference between
   * two real versions rather than as an error code.
   */
  const loadCurrent = useCallback(async (entryId: string): Promise<Conflict | null> => {
    const response = await api.knowledgeRead({ items: [{ entry_id: entryId, view: "document" }] });
    const item = response.items[0];
    if (!item || item.view !== "document") return null;
    return {
      base: {
        entry_id: entryId,
        revision_id: baseline?.revisionId ?? item.current_revision_id,
        version: 0,
        title: baseline?.title ?? "",
        claim: baseline?.claim ?? "",
        kind: baseline?.kind ?? "fact",
        status: "active",
        sensitivity: baseline?.sensitivity ?? "normal",
        updated_at: item.summary.updated_at,
        review_due: false,
        source_count: 0,
        matched_fields: [],
        warnings: [],
      },
      theirs: item.summary,
      theirRevisionId: item.current_revision_id,
      theirsMarkdown: item.document.blocks.map((block) => block.text).join("\n\n"),
      theirsCitations: item.citations,
    };
  }, [api, baseline]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const title = draft.title.trim();
    if (!title) {
      setError(new Error("标题不能为空。"));
      return;
    }

    const creating = !baseline;
    const claim = draft.claim.trim() || title;
    let command: DistributiveOmit<KnowledgeWriteCommand, "request_id">;
    if (creating) {
      const availableCitationIds = draft.addedCitations.map((citation) => citation.id);
      command = {
        scope_id: LOCAL_KNOWLEDGE_SCOPE,
        action: "create",
        title,
        claim,
        document: normalizeDocumentForWrite(documentFromMarkdown(draft.bodyMarkdown, null), availableCitationIds),
        citations: draft.addedCitations,
        kind: draft.kind,
        sensitivity: draft.sensitivity,
        capture_context: { mode: "human" },
      };
    } else {
      const patch = buildRevisePatch(baseline, draft, document ?? null);
      if (Object.keys(patch).length === 0) {
        setError(new Error("没有需要保存的改动。"));
        return;
      }
      const availableCitationIds = [
        ...draft.keptCitationIds,
        ...draft.addedCitations.map((citation) => citation.id),
      ];
      if (patch.document) {
        patch.document = normalizeDocumentForWrite(patch.document as KnowledgeDocument, availableCitationIds);
      } else if (patch.citations && document) {
        const known = new Set(availableCitationIds);
        const hasDanglingRef = document.blocks.some((block) =>
          (block.citation_ids ?? []).some((id) => !known.has(id)),
        );
        if (hasDanglingRef) {
          patch.document = normalizeDocumentForWrite(document, availableCitationIds);
        }
      }
      command = {
        scope_id: LOCAL_KNOWLEDGE_SCOPE,
        action: "revise",
        entry_id: baseline.entryId,
        // Deliberately the revision the editor was opened on, not the latest
        // one. Passing the latest would turn the check into a formality and
        // make "somebody changed this while you were typing" undetectable.
        expected_revision_id: baseline.revisionId,
        patch,
      };
    }

    const withId = { ...command, request_id: requestIds.current.forContent(JSON.stringify(command)) } as KnowledgeWriteCommand;
    setSaving(true);
    setError(null);
    try {
      const response = await api.knowledgeWrite({ commands: [withId], return_view: "summary" });
      const item = response.results[0];
      if (!item) {
        setError(new Error("保存失败。"));
        return;
      }
      if (item.outcome === "failed") {
        const code = item.error?.code;
        if (code === "REVISION_CONFLICT" && baseline) {
          // Keep the draft. Everything the person typed is still here; what
          // they need now is to see what they are writing on top of.
          const current = await loadCurrent(baseline.entryId).catch(() => null);
          setConflict(current ?? null);
          setError(new Error(item.error?.message || "这条知识已被其他窗口修改。"));
          return;
        }
        setError(new Error(item.error?.message || "保存失败"));
        return;
      }
      // The receipt carries the summary, so the panel updates from what the
      // write actually produced rather than from a re-read that could disagree.
      const summary = item.summary;
      if (summary) {
        requestIds.current.settle();
        onSaved(summary, summary.entry_id);
        return;
      }
      requestIds.current.settle();
      onSaved(
        {
          entry_id: item.entry_id ?? baseline?.entryId ?? "",
          revision_id: item.revision_id ?? "",
          version: item.version ?? 0,
          title,
          claim: draft.claim.trim() || title,
          kind: draft.kind,
          status: "active",
          sensitivity: draft.sensitivity,
          updated_at: new Date().toISOString(),
          review_due: false,
          source_count: 0,
          matched_fields: [],
          warnings: [],
        },
        item.entry_id ?? baseline?.entryId ?? "",
      );
    } catch (caught) {
      // The request id is deliberately kept. Whether this reached the server is
      // unknown, and the next press must find out rather than assume.
      setError(caught instanceof WorkspaceApiError
        ? caught
        : new Error(caught instanceof Error ? caught.message : "保存失败"));
    } finally {
      setSaving(false);
    }
  };

  /** Take the other side's content as the new starting point, keeping the draft's edits. */
  const rebaseOntoTheirs = () => {
    if (!conflict || !baseline) return;
    setDraft((current) => ({ ...current, bodyMarkdown: conflict.theirsMarkdown }));
    update({
      keptCitationIds: conflict.theirsCitations.map((citation) => citation.id),
      addedCitations: [],
    });
    setConflict(null);
    setError(null);
  };

  const minimumSensitivity = baseline?.sensitivity ?? "normal";
  const inherited = baseline?.citations ?? [];
  const availableKindOptions = baseline?.kind === "recipient_group"
    ? [...CREATABLE_KIND_OPTIONS, "recipient_group" as KnowledgeKind]
    : CREATABLE_KIND_OPTIONS;

  return (
    <section className="workspace-analysis-editor" aria-label={baseline ? "修订知识" : "新建知识"}>
      <header className="workspace-analysis-editor__header">
        <div className="workspace-analysis-editor__header-info">
          <WorkspaceBadge tone={baseline ? "warning" : "info"}>
            {baseline ? "修订知识模式" : "新建知识条目"}
          </WorkspaceBadge>
          <h3 className="workspace-analysis-editor__title">
            {baseline ? "修订知识" : "新建知识"}
          </h3>
          <p className="workspace-analysis-editor__subtitle">
            沉淀或修订高价值结论，支持多来源引用追溯与版本审计
          </p>
        </div>
        <button
          type="button"
          className="workspace-analysis-editor__close"
          onClick={requestClose}
          disabled={saving}
          aria-label="关闭"
          title="关闭"
        >
          ✕
        </button>
      </header>

      {showDiscardConfirm && (
        <div
          className="workspace-analysis-editor__discard-confirm"
          role="alertdialog"
          aria-label="确认放弃未保存修改"
        >
          <span>有未保存的编辑内容，确定放弃并关闭吗？</span>
          <div className="workspace-analysis-editor__discard-actions">
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => setShowDiscardConfirm(false)} disabled={saving}>
              继续编辑
            </button>
            <button type="button" className="btn btn-sm btn-tint-amber workspace-btn-warning" onClick={onClose} disabled={saving}>
              放弃并关闭
            </button>
          </div>
        </div>
      )}

      {conflict && (
        <WorkspaceState
          kind="shadow"
          title="这条知识已被其他窗口修改"
          detail={`你的草稿已保留。对方的版本更新于 ${formatWorkspaceDate(conflict.theirs.updated_at)}，修订 ${conflict.theirRevisionId}。`}
        />
      )}
      {conflict && (
        <div className="workspace-knowledge-conflict" role="group" aria-label="版本差异">
          <div className="workspace-knowledge-conflict__header">
            <span className="workspace-badge" data-workspace-badge="warning">
              版本冲突
            </span>
            <span className="workspace-knowledge-conflict__title">草稿与服务器最新版本不一致</span>
          </div>
          <dl className="workspace-knowledge-conflict__grid">
            <div>
              <dt>你打开时的标题</dt>
              <dd>{conflict.base.title}</dd>
            </div>
            <div>
              <dt>现在的标题</dt>
              <dd>{conflict.theirs.title}</dd>
            </div>
            <div>
              <dt>现在的结论</dt>
              <dd>{conflict.theirs.claim}</dd>
            </div>
            <div>
              <dt>现在的引用数</dt>
              <dd>{conflict.theirsCitations.length}</dd>
            </div>
          </dl>
          <button
            type="button"
            className="workspace-knowledge-conflict__rebase-btn"
            onClick={rebaseOntoTheirs}
            disabled={saving}
          >
            以对方版本为基础继续编辑
          </button>
        </div>
      )}

      <form onSubmit={submit}>
        <div className="workspace-analysis-editor__field">
          <label htmlFor="knowledge-editor-entry-title">
            标题 <span className="workspace-form__required">*</span>
          </label>
          <input
            id="knowledge-editor-entry-title"
            value={draft.title}
            onChange={(event) => update({ title: event.target.value })}
            placeholder="清晰明确的主题或论点，例如：核心服务发布前须提前 24 小时冻结变更…"
            disabled={saving}
          />
        </div>

        <div className="workspace-analysis-editor__row">
          <div className="workspace-analysis-editor__field">
            <label htmlFor="knowledge-editor-kind">类型</label>
            <select
              id="knowledge-editor-kind"
              value={draft.kind}
              onChange={(event) => update({ kind: event.target.value as KnowledgeKind })}
              disabled={saving}
            >
              {availableKindOptions.map((option) => (
                <option key={option} value={option}>{knowledgeKindLabel(option)}</option>
              ))}
            </select>
          </div>

          <div className="workspace-analysis-editor__field">
            <label htmlFor="knowledge-editor-sensitivity">敏感级别</label>
            <select
              id="knowledge-editor-sensitivity"
              value={draft.sensitivity}
              onChange={(event) => {
                const next = event.target.value as Sensitivity;
                // An entry cannot be made less sensitive than it already is.
                if (SENSITIVITY_RANK[next] < SENSITIVITY_RANK[minimumSensitivity]) return;
                update({ sensitivity: next });
              }}
              disabled={saving}
            >
              {SENSITIVITY_OPTIONS.map((option) => (
                <option
                  key={option}
                  value={option}
                  disabled={SENSITIVITY_RANK[option] < SENSITIVITY_RANK[minimumSensitivity]}
                >
                  {sensitivityLabel(option)}
                </option>
              ))}
            </select>
            {baseline && (
              <p className="workspace-analysis-editor__hint">
                已有知识的敏感级别为{sensitivityLabel(minimumSensitivity)}，修订仅更新内容，不可降低敏感级别。
              </p>
            )}
          </div>
        </div>

        <div className="workspace-analysis-editor__field">
          <label htmlFor="knowledge-editor-claim">结论 / 核心摘要</label>
          <textarea
            id="knowledge-editor-claim"
            className="workspace-analysis-editor__textarea--claim"
            value={draft.claim}
            onChange={(event) => update({ claim: event.target.value })}
            placeholder="提炼核心事实或判断依据，便于日报与快速检索…"
            disabled={saving}
          />
        </div>

        <div className="workspace-analysis-editor__field">
          <div className="workspace-analysis-editor__label-bar">
            <label htmlFor="knowledge-editor-body">正文（Markdown）</label>
            <span className="workspace-analysis-editor__field-tip">支持 Markdown 语法</span>
          </div>
          <textarea
            id="knowledge-editor-body"
            className="workspace-analysis-editor__textarea--body"
            value={draft.bodyMarkdown}
            onChange={(event) => update({ bodyMarkdown: event.target.value })}
            placeholder="详细推导论述、背景信息与事实依据…"
            disabled={saving}
          />
        </div>

        <section className="workspace-analysis-editor__citations-box" aria-labelledby="knowledge-editor-citations-title">
          <div className="workspace-analysis-editor__citations-header">
            <h4 id="knowledge-editor-citations-title">
              引用来源
              <span className="workspace-analysis-editor__citations-count">
                {inherited.filter((citation) => draft.keptCitationIds.includes(citation.id)).length + draft.addedCitations.length}
              </span>
            </h4>
            <button
              type="button"
              className="workspace-analysis-editor__citations-toggle"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((open) => !open)}
              disabled={saving}
            >
              {pickerOpen ? "取消选取" : "从邮件选取引用"}
            </button>
          </div>

          {inherited.length === 0 && draft.addedCitations.length === 0 && (
            <p className="workspace-analysis-editor__hint">还没有引用。可从邮件中选取，摘录会自动带上。</p>
          )}

          <ul className="workspace-analysis-editor__citations-list">
            {inherited
              .filter((citation) => draft.keptCitationIds.includes(citation.id))
              .map((citation) => (
                <li key={citation.id} className="workspace-analysis-editor__citation-item">
                  <span className="workspace-analysis-editor__citation-excerpt">{citation.excerpt}</span>
                  <button
                    type="button"
                    className="workspace-analysis-editor__citation-remove"
                    onClick={() => update({ keptCitationIds: draft.keptCitationIds.filter((id) => id !== citation.id) })}
                    disabled={saving}
                    aria-label={`移除引用 ${citation.id}`}
                  >
                    取消引用
                  </button>
                </li>
              ))}
            {draft.addedCitations.map((citation) => (
              <li key={citation.id} className="workspace-analysis-editor__citation-item">
                <span className="workspace-analysis-editor__citation-excerpt">{citation.excerpt}</span>
                <button
                  type="button"
                  className="workspace-analysis-editor__citation-remove"
                  onClick={() => update({ addedCitations: draft.addedCitations.filter((c) => c.id !== citation.id) })}
                  disabled={saving}
                  aria-label={`移除引用 ${citation.id}`}
                >
                  取消引用
                </button>
              </li>
            ))}
          </ul>
          {baseline && draft.keptCitationIds.length === 0 && (
            <p className="workspace-analysis-editor__hint" role="status">
              已取消全部原有引用，保存后会清空这些引用。
            </p>
          )}
          {pickerOpen && (
            <div ref={pickerRef} className="workspace-analysis-editor__picker">
              <label htmlFor="knowledge-citation-picker">按主题或发件人查找邮件</label>
              <div className="workspace-analysis-editor__picker-bar">
                <input
                  id="knowledge-citation-picker"
                  value={pickerQuery}
                  onChange={(event) => setPickerQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      event.stopPropagation();
                      void searchMail();
                    }
                  }}
                  placeholder="输入发件人、主题关键词…"
                  disabled={saving}
                />
                <button type="button" className="btn btn-sm btn-secondary" onClick={searchMail} disabled={saving || pickerLoading} aria-busy={pickerLoading || undefined}>
                  {pickerLoading ? "查找中…" : "查找"}
                </button>
              </div>
              <ul className="workspace-analysis-editor__picker-results">
                {pickerResults.map((mail) => (
                  <li key={mail.id}>
                    <button
                      type="button"
                      className="workspace-analysis-editor__picker-item"
                      aria-label={`引用 ${mail.subject || "(无主题)"}`}
                      onClick={() => attachCitation(mail)}
                      disabled={saving || !mail.api_mid}
                    >
                      <span className="workspace-analysis-editor__picker-subject">{mail.subject || "(无主题)"}</span>
                      <small className="workspace-analysis-editor__picker-meta">{mail.from_addr || ""} · {formatWorkspaceDate(mail.date)}</small>
                    </button>
                  </li>
                ))}
              </ul>
              {!pickerLoading && pickerQuery && pickerResults.length === 0 && (
                <p className="workspace-analysis-editor__hint">没有匹配的邮件。</p>
              )}
            </div>
          )}
        </section>

        {error && <p role="alert" className="workspace-error">{error.message}</p>}

        <div className="workspace-analysis-editor__actions">
          <button type="button" className="btn btn-md btn-secondary" onClick={requestClose} disabled={saving}>取消</button>
          <button type="submit" className="btn btn-md btn-primary" disabled={saving} aria-busy={saving || undefined}>{saving ? "保存中…" : "保存"}</button>
        </div>
      </form>
    </section>
  );
}
