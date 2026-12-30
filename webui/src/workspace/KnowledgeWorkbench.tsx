import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmModal } from "../components/ConfirmModal";
import { PageHeaderPortal, SideDrawer } from "../components/ui";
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

  return (
    <section
      className="knowledge-workbench"
      aria-labelledby="knowledge-workbench-title"
      data-initial-section={initialSection}
    >
      <PageHeaderPortal
        leading={(
          <div className="knowledge-workbench__title-row ui-header-leading">
            <h1 id="knowledge-workbench-title" className="ui-page-header-title ui-header-title">知识</h1>
          </div>
        )}
        trailing={(() => {
          const policyLabel = policySummary?.isDirty
            ? "可信来源 · 未保存"
            : policySummary && policySummary.enabledCount > 0
              ? `可信来源 (${policySummary.enabledCount})`
              : "可信来源";
          const policyDescription = policySummary?.isDirty
            ? "可信来源有未保存更改"
            : policySummary && policySummary.enabledCount > 0
              ? `已启用 ${policySummary.enabledCount} 条可信来源`
              : "默认严格模式（0 条可信来源）";
          return (
            <button
              type="button"
              className={`btn btn-sm ${showPolicy ? "btn-tint-blue" : policySummary?.isDirty ? "btn-tint-amber" : "btn-secondary"} knowledge-workbench__policy-trigger`}
              data-dirty={policySummary?.isDirty ? "true" : undefined}
              aria-expanded={showPolicy}
              aria-controls="knowledge-policy-region"
              aria-label={`${policyLabel}（${policyDescription}）`}
              title={policyDescription}
              onClick={() => setShowPolicy((open) => !open)}
            >
              {policyLabel}
            </button>
          );
        })()}
      />

      <SideDrawer
        open={showPolicy}
        title="可信来源设置"
        subtitle="知识沉淀策略与外部记忆运行状态"
        onClose={handleClosePolicy}
        closeLabel="收起设置"
        width="wide"
      >
        <div id="knowledge-policy-region">
          <KnowledgePolicySettings
            api={api}
            onClose={handleClosePolicy}
            embeddedInDrawer
            onPolicyChange={handlePolicyChange}
            initialDraft={policyDraft}
            onDraftChange={setPolicyDraft}
          />
        </div>
      </SideDrawer>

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
