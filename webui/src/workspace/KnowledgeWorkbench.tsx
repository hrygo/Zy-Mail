import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmModal } from "../components/ConfirmModal";
import { UiIcon } from "../components/ui/SvgIcon";
import {
  KnowledgePolicyDraftSnapshot,
  KnowledgePolicySettings,
} from "./KnowledgePolicySettings";

import { KnowledgeLibrary } from "./KnowledgeLibrary";
import { WorkspaceApi, createWorkspaceApi } from "./api";
import { KnowledgeTrustPolicy, WorkspaceSection } from "./types";

type KnowledgeWorkbenchProps = {
  initialSection?: WorkspaceSection;
  api?: WorkspaceApi;
  openEntryId?: string | null;
  onSelectEntry?: (entryId: string | null) => void;
  onNavigationGuardChange?: (guard: (() => Promise<boolean>) | null) => void;
};

export function KnowledgeWorkbench({
  initialSection = "knowledge",
  api: providedApi,
  openEntryId = null,
  onSelectEntry,
  onNavigationGuardChange,
}: KnowledgeWorkbenchProps) {
  const api = useMemo(() => providedApi || createWorkspaceApi(), [providedApi]);
  const [showPolicy, setShowPolicy] = useState(false);
  const [policyDraft, setPolicyDraft] = useState<KnowledgePolicyDraftSnapshot | null>(null);
  const [policySummary, setPolicySummary] = useState<{
    version: number;
    enabledCount: number;
    totalCount: number;
    isDirty: boolean;
  } | null>(null);

  const handlePolicyChange = useCallback(
    (next: KnowledgeTrustPolicy, meta?: { isDirty: boolean }) => {
      setPolicySummary({
        version: next.version,
        enabledCount: next.channels.filter((channel) => channel.enabled).length,
        totalCount: next.channels.length,
        isDirty: Boolean(meta?.isDirty),
      });
    },
    [],
  );
  const handleClosePolicy = useCallback(() => setShowPolicy(false), []);
  const [confirmLeaveDraft, setConfirmLeaveDraft] = useState(false);
  const pendingExternalNavigationRef = useRef<((allowed: boolean) => void) | null>(null);
  const navigationPromptRef = useRef(false);
  const navigationDirtyRef = useRef(false);
  navigationDirtyRef.current = Boolean(policySummary?.isDirty);

  useEffect(() => {
    onNavigationGuardChange?.(async () => {
      if (navigationPromptRef.current) return false;
      if (!navigationDirtyRef.current) return true;
      return new Promise<boolean>((resolve) => {
        navigationPromptRef.current = true;
        pendingExternalNavigationRef.current = resolve;
        setConfirmLeaveDraft(true);
      });
    });
    return () => {
      onNavigationGuardChange?.(null);
      pendingExternalNavigationRef.current?.(false);
      pendingExternalNavigationRef.current = null;
      navigationPromptRef.current = false;
    };
  }, [onNavigationGuardChange]);

  useEffect(() => {
    const warnOnUnload = (event: BeforeUnloadEvent) => {
      if (!navigationDirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnOnUnload);
    return () => window.removeEventListener("beforeunload", warnOnUnload);
  }, []);

  useEffect(() => {
    if (!showPolicy) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleClosePolicy();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showPolicy, handleClosePolicy]);

  return (
    <section
      className="knowledge-workbench"
      aria-labelledby="knowledge-workbench-title"
      data-initial-section={initialSection}
    >
      <header className="knowledge-workbench__header">
        <div className="knowledge-workbench__brand">
          <div className="knowledge-workbench__icon" aria-hidden="true"><UiIcon name="brain" size={20} /></div>
          <div className="knowledge-workbench__info">
            <div className="knowledge-workbench__title-row">
              <h1 id="knowledge-workbench-title" className="knowledge-workbench__title">知识</h1>
              <span className="knowledge-workbench__badge">沉淀中枢</span>
              {policySummary && (
                <span
                  className="knowledge-workbench__policy-summary"
                  data-tone={
                    policySummary.isDirty
                      ? "warning"
                      : policySummary.enabledCount > 0
                        ? "active"
                        : "default"
                  }
                >
                  {policySummary.isDirty
                    ? "可信来源有未保存更改"
                    : policySummary.enabledCount > 0
                      ? `已启用 ${policySummary.enabledCount} 条可信来源`
                      : "默认严格模式（0 条可信来源）"}
                </span>
              )}
            </div>
            <p className="knowledge-workbench__description">
              Agent 在每日日报中沉淀的可复用结论。每条都能回到原邮件核对出处；不准确可以直接修改。
            </p>
          </div>
        </div>

        <div className="knowledge-workbench__header-actions">
          <button
            type="button"
            className={`btn btn-sm ${showPolicy ? "btn-tint-blue" : "btn-secondary"} knowledge-workbench__policy-trigger`}
            aria-expanded={showPolicy}
            aria-controls="knowledge-policy-region"
            onClick={() => setShowPolicy((open) => !open)}
          >
            可信来源设置
          </button>
        </div>
      </header>

      {showPolicy && (
        <div
          id="knowledge-policy-region"
          className="workspace-drawer-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="知识沉淀策略与外部记忆运行状态"
        >
          <div className="workspace-drawer-backdrop" onClick={handleClosePolicy} />
          <div className="workspace-drawer-container knowledge-workbench__policy-drawer">
            <KnowledgePolicySettings
              api={api}
              onClose={handleClosePolicy}
              onPolicyChange={handlePolicyChange}
              initialDraft={policyDraft}
              onDraftChange={setPolicyDraft}
            />
          </div>
        </div>
      )}

      <div className="knowledge-workbench__panel">
        <KnowledgeLibrary
          api={api}
          openEntryId={openEntryId}
          onSelectEntry={onSelectEntry}
        />
      </div>
      <ConfirmModal
        isOpen={confirmLeaveDraft}
        title="确认离开"
        message="当前页面有未保存的更改，确定放弃并离开吗？"
        confirmText="放弃更改并离开"
        cancelText="继续编辑"
        onConfirm={() => {
          setConfirmLeaveDraft(false);
          navigationPromptRef.current = false;
          const resolve = pendingExternalNavigationRef.current;
          pendingExternalNavigationRef.current = null;
          resolve?.(true);
        }}
        onCancel={() => {
          setConfirmLeaveDraft(false);
          navigationPromptRef.current = false;
          const resolve = pendingExternalNavigationRef.current;
          pendingExternalNavigationRef.current = null;
          resolve?.(false);
        }}
      />
    </section>
  );
}
