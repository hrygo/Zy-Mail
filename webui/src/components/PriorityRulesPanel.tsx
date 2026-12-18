import React, { useEffect, useRef, useState } from "react";
import {
  PriorityLevel,
  PriorityRule,
  PriorityRuleMatch,
  PriorityRuleType,
  PriorityRulesSnapshot,
} from "../types";

import { ConfirmModal } from "./ConfirmModal";
import { PriorityRulesHistoryPanel } from "./PriorityRulesHistoryPanel";

const LOAD_ERROR_MESSAGE = "优先级规则暂时无法读取，当前为只读状态。";
const SAVE_ERROR_MESSAGE = "保存优先级规则失败，请稍后重试。";
const RULE_ACTIONS = {
  P0: "固定为 P0",
  P1: "固定为 P1",
  P2: "固定为 P2",
  watch: "关注（至少 P1）",
} satisfies Record<PriorityLevel | "watch", string>;

type RuleAction = keyof typeof RULE_ACTIONS;
type RuleField = "enabled" | "type" | "pattern" | "match" | "action";

type NewRuleDraft = {
  type: PriorityRuleType;
  pattern: string;
  action: RuleAction;
};

const NEW_RULE_GUIDANCE: Record<PriorityRuleType, {
  title: string;
  description: string;
  detail: string;
  placeholder: string;
  help: string;
}> = {
  sender: {
    title: "邮箱地址精准匹配",
    description: "只有发件邮箱地址完全相同时才会命中。",
    detail: "不匹配显示名称、域名或地址片段",
    placeholder: "alice@example.com",
    help: "请输入完整邮箱地址，例如 alice@example.com",
  },
  keyword: {
    title: "主题和正文包含匹配",
    description: "主题或正文中出现这段文字时就会命中。",
    detail: "不区分大小写，不支持正则或通配符",
    placeholder: "报销",
    help: "请输入关键词或短语，例如 报销",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function parseRule(value: unknown): PriorityRule {
  if (!isRecord(value)) throw new Error("invalid rule");
  const type = value.type;
  const match = value.match;
  const level = value.level;
  const mode = value.mode === undefined ? (level === "P1" ? "watch" : "fixed") : value.mode;
  if (
    typeof value.id !== "string" ||
    typeof value.enabled !== "boolean" ||
    (type !== "sender" && type !== "keyword") ||
    typeof value.pattern !== "string" ||
    (match !== "exact" && match !== "contains") ||
    (level !== "P0" && level !== "P1" && level !== "P2") ||
    (mode !== "fixed" && mode !== "watch") ||
    (mode === "watch" && level !== "P1") ||
    (value.source !== "user" && value.source !== "legacy") ||
    (type === "keyword" && match !== "contains")
  ) {
    throw new Error("invalid rule");
  }
  return {
    id: value.id,
    enabled: value.enabled,
    type,
    pattern: value.pattern,
    match,
    level,
    mode,
    source: value.source,
  };
}

function parseSnapshot(value: unknown): PriorityRulesSnapshot {
  if (!isRecord(value) || value.schema_version !== 1 || typeof value.revision !== "number" || !Number.isInteger(value.revision) || value.revision < 1 || typeof value.updated_at !== "string" || !Array.isArray(value.rules)) {
    throw new Error("invalid snapshot");
  }
  const rules = value.rules.map(parseRule);
  const ids = new Set<string>();
  for (const rule of rules) {
    if (ids.has(rule.id)) throw new Error("invalid snapshot");
    ids.add(rule.id);
  }
  return {
    schema_version: 1,
    revision: value.revision,
    updated_at: value.updated_at,
    rules,
    ...(typeof value.recovered_from_backup === "boolean" ? { recovered_from_backup: value.recovered_from_backup } : {}),
    ...(typeof value.degraded === "boolean" ? { degraded: value.degraded } : {}),
  };
}

function cloneRules(rules: PriorityRule[]): PriorityRule[] {
  return rules.map((rule) => ({ ...rule }));
}

async function readSnapshotResponse(response: Response): Promise<PriorityRulesSnapshot> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("invalid response");
  }
  if (!response.ok) throw new Error(response.status === 409 ? "conflict" : "request failed");
  return parseSnapshot(payload);
}

function ruleActionFields(action: RuleAction): Pick<PriorityRule, "mode" | "level"> {
  return action === "watch" ? { mode: "watch", level: "P1" } : { mode: "fixed", level: action };
}

function createDraftRule({ type, pattern, action }: NewRuleDraft, sequence: number): PriorityRule {
  return {
    id: `draft-rule-${Date.now()}-${sequence}`,
    enabled: true,
    type,
    pattern,
    match: type === "sender" ? "exact" : "contains",
    ...ruleActionFields(action),
    source: "user",
  };
}

function moveRule(rules: PriorityRule[], sourceId: string, targetIndex: number): PriorityRule[] {
  const sourceIndex = rules.findIndex((rule) => rule.id === sourceId);
  if (sourceIndex < 0 || sourceIndex === targetIndex) return rules;
  const next = [...rules];
  const [source] = next.splice(sourceIndex, 1);
  next.splice(Math.max(0, Math.min(targetIndex, next.length)), 0, source);
  return next;
}

function rulePatternHelp(rule: PriorityRule): string {
  if (rule.type === "sender" && rule.match === "exact") {
    return "仅匹配完整邮箱地址，不匹配显示名称、域名或地址片段";
  }
  if (rule.type === "sender") {
    return "旧兼容规则：在发件人文本中查找包含内容，可保留完整邮箱地址或旧显示文本";
  }
  return "在主题和正文中查找短语，不区分大小写";
}

function newRulePreview(draft: NewRuleDraft): string {
  const pattern = draft.pattern.trim();
  if (!pattern) return "填写匹配内容后，这条规则才会加入草稿。";
  const condition = draft.type === "sender" ? `发件人邮箱地址等于“${pattern}”` : `主题或正文包含“${pattern}”`;
  const eligibility = draft.action === "P0" ? "本人须在收件人 To 中。" : "";
  return `${condition}时，${RULE_ACTIONS[draft.action]}。${eligibility}`;
}

export function PriorityRulesPanel({
  onHistoryApplied,
  onNavigationGuardChange,
}: {
  onHistoryApplied?: () => void;
  onNavigationGuardChange?: (guard: (() => Promise<boolean>) | null) => void;
}) {
  const [serverSnapshot, setServerSnapshot] = useState<PriorityRulesSnapshot | null>(null);
  const [draftRules, setDraftRules] = useState<PriorityRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [draftMessage, setDraftMessage] = useState<string | null>(null);
  const [newRuleDraft, setNewRuleDraft] = useState<NewRuleDraft | null>(null);
  const [newRuleError, setNewRuleError] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [historyApplying, setHistoryApplying] = useState(false);
  const draggedRuleRef = useRef<string | null>(null);
  const draftSequence = useRef(0);
  const mounted = useRef(true);
  const newRulePatternRef = useRef<HTMLInputElement>(null);
  const [confirmLeaveDraft, setConfirmLeaveDraft] = useState(false);
  const pendingExternalNavigationRef = useRef<((allowed: boolean) => void) | null>(null);
  const navigationPromptRef = useRef(false);
  const navigationDirtyRef = useRef(false);
  const navigationBusyRef = useRef(false);

  const loadSnapshot = async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const snapshot = await fetch("/api/priority-rules").then(readSnapshotResponse);
      if (!mounted.current) return;
      setServerSnapshot(snapshot);
      setDraftRules(cloneRules(snapshot.rules));
      setUnavailable(false);
      setConflictMessage(null);
      setSuccessMessage(null);
      setDraftMessage(null);
      setNewRuleDraft(null);
      setNewRuleError(null);
      setPendingDeleteId(null);
    } catch {
      if (!mounted.current) return;
      setUnavailable(true);
      setErrorMessage(LOAD_ERROR_MESSAGE);
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void loadSnapshot();
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (newRuleDraft) newRulePatternRef.current?.focus();
  }, [newRuleDraft?.type]);

  const isDirty = serverSnapshot !== null && JSON.stringify(serverSnapshot.rules) !== JSON.stringify(draftRules);
  const enabledRuleCount = draftRules.filter((rule) => rule.enabled).length;
  const rulesReady = !loading && !saving && !unavailable && serverSnapshot !== null && !serverSnapshot.degraded;
  const canEdit = rulesReady && !historyApplying;
  const hasDraft = isDirty || newRuleDraft !== null || pendingDeleteId !== null;
  const newRuleGuidance = newRuleDraft ? NEW_RULE_GUIDANCE[newRuleDraft.type] : null;
  navigationDirtyRef.current = hasDraft;
  navigationBusyRef.current = saving || historyApplying;

  useEffect(() => {
    onNavigationGuardChange?.(async () => {
      if (navigationBusyRef.current) {
        setErrorMessage("操作正在进行，请稍后再离开。");
        return false;
      }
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
      if (!navigationDirtyRef.current && !navigationBusyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnOnUnload);
    return () => window.removeEventListener("beforeunload", warnOnUnload);
  }, []);

  const updateRule = (id: string, field: RuleField, value: string | boolean) => {
    setDraftRules((current) => current.map((rule) => {
      if (rule.id !== id) return rule;
      if (field === "enabled") return { ...rule, enabled: Boolean(value) };
      if (field === "type") {
        const type = value as PriorityRuleType;
        return { ...rule, type, match: type === "sender" ? "exact" : "contains" };
      }
      if (field === "match") return { ...rule, match: value as PriorityRuleMatch };
      if (field === "action") return { ...rule, ...ruleActionFields(value as RuleAction) };
      return { ...rule, pattern: String(value) };
    }));
    setDraftMessage(null);
    setSuccessMessage(null);
    setConflictMessage(null);
  };

  const openNewRule = (type: PriorityRuleType) => {
    setNewRuleDraft({ type, pattern: "", action: "watch" });
    setNewRuleError(null);
    setPendingDeleteId(null);
    setDraftMessage(null);
    setSuccessMessage(null);
    setConflictMessage(null);
  };

  const closeNewRule = () => {
    setNewRuleDraft(null);
    setNewRuleError(null);
  };

  const submitNewRule = () => {
    if (!newRuleDraft) return;
    const pattern = newRuleDraft.pattern.trim();
    if (!pattern) {
      setNewRuleError(newRuleDraft.type === "sender" ? "请输入完整邮箱地址。" : "请输入关键词或短语。");
      return;
    }
    draftSequence.current += 1;
    const rule = createDraftRule({ ...newRuleDraft, pattern }, draftSequence.current);
    setDraftRules((current) => [...current, rule]);
    setNewRuleDraft(null);
    setNewRuleError(null);
    setDraftMessage("规则已加入草稿，点击“保存更改”后才会生效。");
    setSuccessMessage(null);
    setConflictMessage(null);
  };

  const requestDeleteRule = (id: string) => {
    setPendingDeleteId(id);
    setDraftMessage(null);
    setSuccessMessage(null);
    setConflictMessage(null);
  };

  const cancelDeleteRule = () => {
    setPendingDeleteId(null);
  };

  const confirmDeleteRule = (id: string) => {
    if (pendingDeleteId !== id) return;
    setDraftRules((current) => current.filter((rule) => rule.id !== id));
    setPendingDeleteId(null);
    setDraftMessage("规则已从草稿移除，点击“保存更改”后才会生效。");
    setSuccessMessage(null);
    setConflictMessage(null);
  };

  const moveBy = (id: string, delta: -1 | 1) => {
    setDraftRules((current) => {
      const index = current.findIndex((rule) => rule.id === id);
      if (index < 0) return current;
      return moveRule(current, id, index + delta);
    });
    setDraftMessage(null);
    setSuccessMessage(null);
    setConflictMessage(null);
  };

  const handleDragStart = (event: React.DragEvent<HTMLElement>, id: string) => {
    if (!canEdit) return;
    draggedRuleRef.current = id;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", id);
    }
  };

  const handleDrop = (event: React.DragEvent<HTMLElement>, targetId: string) => {
    if (!canEdit) return;
    event.preventDefault();
    const sourceId = draggedRuleRef.current || event.dataTransfer?.getData?.("text/plain") || null;
    setDraftRules((current) => {
      const targetIndex = current.findIndex((rule) => rule.id === targetId);
      if (!sourceId || targetIndex < 0) return current;
      return moveRule(current, sourceId, targetIndex + 1);
    });
    draggedRuleRef.current = null;
    setDraftMessage(null);
    setSuccessMessage(null);
    setConflictMessage(null);
  };

  const save = async (): Promise<number | null> => {
    if (!serverSnapshot || !isDirty || !canEdit || pendingDeleteId !== null) return null;
    setSaving(true);
    setErrorMessage(null);
    setConflictMessage(null);
    setSuccessMessage(null);
    setDraftMessage(null);
    try {
      const response = await fetch("/api/priority-rules", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ revision: serverSnapshot.revision, rules: cloneRules(draftRules) }),
      });
      if (!response.ok) {
        if (response.status === 409) {
          setConflictMessage("服务端已有更新版本，请重新加载最新规则后再决定是否重做修改。");
        } else {
          setErrorMessage(SAVE_ERROR_MESSAGE);
        }
        return null;
      }
      const savedSnapshot = await readSnapshotResponse(response);
      setServerSnapshot(savedSnapshot);
      setDraftRules(cloneRules(savedSnapshot.rules));
      setSuccessMessage("规则已保存，将在下一次邮件同步时生效。");
      return savedSnapshot.revision;
    } catch {
      setErrorMessage(SAVE_ERROR_MESSAGE);
      return null;
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="priority-rules-container" aria-labelledby="priority-rules-title" aria-busy={loading}>
      <header className="priority-rules-header">
        <div className="priority-rules-heading">
          <p className="priority-rules-eyebrow">分类配置</p>
          <div className="priority-rules-title-row">
            <h2 id="priority-rules-title">优先级规则</h2>
            {serverSnapshot && <span className="priority-rules-revision" data-tabular="true">revision {serverSnapshot.revision}</span>}
          </div>
          <p className="priority-rules-description">
            固定规则按列表顺序生效。本人未在收件人 To 中时，跳过该条 P0 规则并继续匹配。
            没有适用的固定规则时，命中关注规则会将优先级提高到至少 P1。
          </p>
        </div>
        <div className="priority-rules-summary" data-rules-summary aria-label="规则统计">
          <div className="priority-rules-stat">
            <strong>{draftRules.length} 条</strong>
            <span>规则</span>
          </div>
          <div className="priority-rules-stat">
            <strong>{enabledRuleCount} 条</strong>
            <span>启用</span>
          </div>
        </div>
      </header>

      <div className="priority-rules-scope-note" role="note">
        <svg aria-hidden="true" viewBox="0 0 24 24" focusable="false">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 10v6M12 7.5h.01" />
        </svg>
        <span>规则保存后会用于新同步的邮件。历史入站邮件可先预览，再应用已保存的规则。</span>
      </div>

      <div className="priority-rules-feedback" data-rules-feedback aria-live="polite" aria-atomic="true">
        {serverSnapshot?.recovered_from_backup && (
          <div className="priority-rules-banner priority-rules-banner--warning" role="alert">
            <span className="priority-rules-banner-icon" aria-hidden="true">!</span>
            <span>规则文件已从备份恢复，请核对后再保存。</span>
          </div>
        )}
        {serverSnapshot?.degraded && (
          <div className="priority-rules-banner priority-rules-banner--error" role="alert">
            <span className="priority-rules-banner-icon" aria-hidden="true">!</span>
            <span>规则文件处于降级状态，当前不可编辑。</span>
          </div>
        )}
        {errorMessage && (
          <div className="priority-rules-banner priority-rules-banner--error" role="alert">
            <span className="priority-rules-banner-icon" aria-hidden="true">!</span>
            <span>{errorMessage}</span>
          </div>
        )}
        {conflictMessage && (
          <div className="priority-rules-banner priority-rules-banner--conflict" role="alert">
            <span className="priority-rules-banner-icon" aria-hidden="true">↻</span>
            <span>{conflictMessage}</span>
            <button type="button" className="priority-rules-banner-action" onClick={() => void loadSnapshot()}>
              重新加载最新规则
            </button>
          </div>
        )}
        {successMessage && (
          <div className="priority-rules-banner priority-rules-banner--success" role="status">
            <span className="priority-rules-banner-icon" aria-hidden="true">✓</span>
            <span>{successMessage}</span>
          </div>
        )}
        {draftMessage && (
          <div className="priority-rules-banner priority-rules-banner--info" role="status">
            <span className="priority-rules-banner-icon" aria-hidden="true">i</span>
            <span>{draftMessage}</span>
          </div>
        )}
      </div>

      <div className="priority-rules-toolbar">
        <div className="priority-rules-add-actions">
          <span className="priority-rules-toolbar-label">新增规则</span>
          <div className="priority-rules-button-group">
            <button type="button" onClick={() => openNewRule("sender")} disabled={!canEdit} className="btn btn-secondary priority-rules-add-button">
              <span aria-hidden="true">＋</span>
              新增发件人规则
            </button>
            <button type="button" onClick={() => openNewRule("keyword")} disabled={!canEdit} className="btn btn-secondary priority-rules-add-button">
              <span aria-hidden="true">＋</span>
              新增关键词规则
            </button>
          </div>
        </div>
        <div className="priority-rules-save-actions">
          {isDirty && <span className="priority-rules-dirty-indicator" role="status">有未保存更改</span>}
          <button
            type="button"
            onClick={() => {
              if (serverSnapshot) {
                setDraftRules(cloneRules(serverSnapshot.rules));
                setConflictMessage(null);
                setSuccessMessage(null);
                setDraftMessage(null);
                setPendingDeleteId(null);
                setNewRuleDraft(null);
                setNewRuleError(null);
              }
            }}
            disabled={!canEdit || !isDirty || pendingDeleteId !== null}
            className="btn btn-secondary"
          >
            取消
          </button>
          <button type="button" onClick={() => void save()} disabled={!canEdit || !isDirty || pendingDeleteId !== null} className="btn btn-primary priority-rules-save-button">
            {saving && <span className="priority-rules-spinner" aria-hidden="true" />}
            {saving ? "保存中…" : "保存更改"}
          </button>
        </div>
      </div>

      {newRuleDraft && (
        <section className="priority-rules-new-rule" data-new-rule aria-labelledby="priority-new-rule-title">
          <div className="priority-rules-new-rule-header">
            <div>
              <p className="priority-rules-eyebrow">新建规则</p>
              <h3 id="priority-new-rule-title">新建{newRuleDraft.type === "sender" ? "发件人" : "关键词"}规则</h3>
              <p className="priority-rules-new-rule-description">先填写条件，确认后加入当前草稿；保存后才会影响后续同步。</p>
            </div>
            <button type="button" className="priority-rules-icon-button priority-rules-new-rule-close" data-new-rule-action="cancel" aria-label="取消新建规则" title="取消新建规则" onClick={closeNewRule}>×</button>
          </div>
          <div className="priority-rules-new-rule-fields">
            <label className="priority-rules-field priority-rules-field--pattern">
              <span>匹配内容</span>
              <input
                ref={newRulePatternRef}
                className="priority-rules-control"
                data-new-rule-field="pattern"
                type="text"
                value={newRuleDraft.pattern}
                placeholder={newRuleGuidance?.placeholder}
                aria-describedby="priority-new-rule-pattern-help"
                aria-invalid={newRuleError ? "true" : "false"}
                disabled={!canEdit}
                onChange={(event) => {
                  const value = event.target.value;
                  setNewRuleDraft((current) => current ? { ...current, pattern: value } : current);
                  setNewRuleError(null);
                }}
                onInput={(event) => {
                  const value = event.currentTarget.value;
                  setNewRuleDraft((current) => current ? { ...current, pattern: value } : current);
                  setNewRuleError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    closeNewRule();
                  } else if (event.key === "Enter" && newRuleDraft.pattern.trim()) {
                    event.preventDefault();
                    submitNewRule();
                  }
                }}
              />
              <small id="priority-new-rule-pattern-help">{newRuleGuidance?.help}</small>
            </label>
            <div className="priority-rules-field priority-rules-new-rule-semantics" data-new-rule-field="match" aria-label="匹配方式">
              <span>匹配方式</span>
              <strong>{newRuleGuidance?.title}</strong>
              <small>{newRuleGuidance?.description} {newRuleGuidance?.detail}。</small>
            </div>
            <label className="priority-rules-field">
              <span>规则动作</span>
              <select
                className={`priority-rules-control priority-rules-level-control priority-rules-level-control--${ruleActionFields(newRuleDraft.action).level}`}
                data-new-rule-field="action"
                aria-label="新规则动作"
                value={newRuleDraft.action}
                disabled={!canEdit}
                onChange={(event) => setNewRuleDraft((current) => current ? { ...current, action: event.target.value as RuleAction } : current)}
              >
                {Object.entries(RULE_ACTIONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
          </div>
          <p className="priority-rules-new-rule-preview" aria-live="polite">{newRulePreview(newRuleDraft)}</p>
          {newRuleError && <p className="priority-rules-new-rule-error" role="alert">{newRuleError}</p>}
          <div className="priority-rules-new-rule-footer">
            <span>新规则默认启用；添加后仍需点击“保存更改”才会真正生效。</span>
            <div className="priority-rules-new-rule-actions">
              <button type="button" className="btn btn-secondary" data-new-rule-action="cancel" onClick={closeNewRule}>取消</button>
              <button type="button" className="btn btn-primary" data-new-rule-action="submit" disabled={!canEdit || !newRuleDraft.pattern.trim()} onClick={submitNewRule}>添加规则</button>
            </div>
          </div>
        </section>
      )}

      {loading && (
        <div className="priority-rules-state priority-rules-state--loading" role="status">
          <span className="priority-rules-spinner" aria-hidden="true" />
          <span>正在加载规则…</span>
        </div>
      )}
      {!loading && unavailable && !serverSnapshot && (
        <div className="priority-rules-state priority-rules-state--error" role="status">
          <div className="priority-rules-state-icon" aria-hidden="true">!</div>
          <div className="priority-rules-state-copy">
            <strong>暂时无法加载规则</strong>
            <span>请检查 WebUI 服务状态后重试。</span>
          </div>
          <button type="button" className="btn btn-secondary" onClick={() => void loadSnapshot()}>重新加载</button>
        </div>
      )}
      {!loading && serverSnapshot && (
        <div className="priority-rules-list-shell">
          <PriorityRulesHistoryPanel
            revision={serverSnapshot.revision}
            disabled={!rulesReady || hasDraft || conflictMessage !== null}
            hasDraft={hasDraft}
            onSaveAndPreview={isDirty && canEdit && pendingDeleteId === null && newRuleDraft === null ? save : undefined}
            onReloadRules={() => void loadSnapshot()}
            onApplyingChange={setHistoryApplying}
            onApplied={onHistoryApplied}
          />
          <div className="priority-rules-list-header">
            <div>
              <h3>规则顺序</h3>
              <p>匹配到第一条适用的固定规则后即采用该等级。</p>
            </div>
            <span className="priority-rules-order-hint"><span aria-hidden="true">⠿</span> 拖动或使用箭头排序</span>
          </div>
          {draftRules.length === 0 ? (
            <div className="priority-rules-empty-state" role="status">
              <div className="priority-rules-empty-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" focusable="false">
                  <path d="M5 7h14M5 12h14M5 17h9" />
                  <circle cx="18" cy="17" r="2" />
                </svg>
              </div>
              <strong>暂无优先级规则</strong>
              <span>添加发件人或关键词规则，让新同步的邮件自动进入合适的优先级。</span>
            </div>
          ) : (
            <ol aria-label="优先级规则列表" className="priority-rules-list">
              {draftRules.map((rule, index) => (
                <li
                  key={rule.id}
                  data-rule-row={rule.id}
                  data-rule-position={String(index + 1)}
                  data-rule-enabled={rule.enabled ? "true" : "false"}
                  aria-label={`第 ${index + 1} 条规则：${rule.pattern || "未填写匹配内容"}`}
                  className={`priority-rules-row${rule.enabled ? "" : " priority-rules-row--disabled"}${pendingDeleteId === rule.id ? " priority-rules-row--pending-delete" : ""}`}
                  draggable={canEdit && pendingDeleteId !== rule.id}
                  onDragStart={(event) => handleDragStart(event, rule.id)}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => handleDrop(event, rule.id)}
                  onDragEnd={() => { draggedRuleRef.current = null; }}
                >
                  <div className="priority-rules-row-grid">
                    <div className="priority-rules-row-order">
                      <span className="priority-rules-position" data-rule-position aria-label={`第 ${index + 1} 条`}>{String(index + 1).padStart(2, "0")}</span>
                      <button type="button" aria-label="拖动规则" title="拖动排序" disabled={!canEdit} className="priority-rules-drag-handle">⠿</button>
                    </div>
                    <div className="priority-rules-row-body">
                      <div className="priority-rules-row-toolbar">
                        <div className="priority-rules-row-meta">
                          <label className="priority-rules-toggle">
                            <input type="checkbox" checked={rule.enabled} disabled={!canEdit} aria-label="启用规则" data-rule-field="enabled" onChange={(event) => updateRule(rule.id, "enabled", event.target.checked)} />
                            <span className="priority-rules-switch" aria-hidden="true" />
                            <span>启用</span>
                          </label>
                          <span className={`priority-rules-level-badge priority-rules-level-badge--${rule.level}`} data-priority-level={rule.level}>{RULE_ACTIONS[rule.mode === "watch" ? "watch" : rule.level]}</span>
                          <span className="priority-rules-type-badge">{rule.type === "sender" ? "发件人" : "关键词"}</span>
                          {rule.source === "legacy" && <span className="priority-rules-legacy-badge">旧版规则</span>}
                          {pendingDeleteId === rule.id && <span className="priority-rules-pending-delete-badge">待确认</span>}
                        </div>
                        <div className="priority-rules-row-actions">
                          {pendingDeleteId === rule.id ? (
                            <div className="priority-rules-delete-confirmation" role="group" aria-label="确认删除规则">
                              <span>确认移除这条规则？删除仅影响当前草稿，保存后才会生效。</span>
                              <button type="button" className="priority-rules-delete-button" data-rule-action="confirm-delete" onClick={() => confirmDeleteRule(rule.id)} autoFocus>确认删除</button>
                              <button type="button" className="priority-rules-icon-button priority-rules-delete-cancel" data-rule-action="cancel-delete" onClick={cancelDeleteRule}>保留规则</button>
                            </div>
                          ) : (
                            <>
                              <button type="button" aria-label="规则上移" title="上移" disabled={!canEdit || index === 0} onClick={() => moveBy(rule.id, -1)} className="priority-rules-icon-button">↑</button>
                              <button type="button" aria-label="规则下移" title="下移" disabled={!canEdit || index === draftRules.length - 1} onClick={() => moveBy(rule.id, 1)} className="priority-rules-icon-button">↓</button>
                              <button type="button" aria-label="删除规则" title="删除规则" disabled={!canEdit} onClick={() => requestDeleteRule(rule.id)} className="priority-rules-delete-button">删除</button>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="priority-rules-fields">
                        <label className="priority-rules-field">
                          <span>规则类型</span>
                          <select className="priority-rules-control" aria-label="规则类型" data-rule-field="type" value={rule.type} disabled={!canEdit} onChange={(event) => updateRule(rule.id, "type", event.target.value)}>
                            <option value="sender">发件人</option>
                            <option value="keyword">关键词</option>
                          </select>
                        </label>
                        <label className="priority-rules-field priority-rules-field--pattern">
                          <span>匹配内容</span>
                          <input className="priority-rules-control" aria-label="规则模式" aria-describedby={`priority-rule-pattern-help-${rule.id}`} data-rule-field="pattern" type="text" value={rule.pattern} disabled={!canEdit} placeholder={rule.type === "sender" ? "完整邮箱地址" : "主题或正文短语"} onChange={(event) => updateRule(rule.id, "pattern", event.target.value)} onInput={(event) => updateRule(rule.id, "pattern", event.currentTarget.value)} />
                          <small id={`priority-rule-pattern-help-${rule.id}`}>{rulePatternHelp(rule)}</small>
                        </label>
                        <label className="priority-rules-field">
                          <span>匹配方式</span>
                          <select className="priority-rules-control" aria-label="匹配方式" data-rule-field="match" value={rule.match} disabled={!canEdit} onChange={(event) => updateRule(rule.id, "match", event.target.value)}>
                            {rule.type === "sender" && <option value="exact">邮箱地址精准匹配</option>}
                            {rule.type === "sender" && rule.source === "legacy" && <option value="contains">发件人文本包含</option>}
                            {rule.type === "keyword" && <option value="contains">主题和正文包含</option>}
                          </select>
                        </label>
                        <label className="priority-rules-field">
                          <span>规则动作</span>
                          <select className={`priority-rules-control priority-rules-level-control priority-rules-level-control--${rule.level}`} aria-label="规则动作" data-rule-field="action" value={rule.mode === "watch" ? "watch" : rule.level} disabled={!canEdit} onChange={(event) => updateRule(rule.id, "action", event.target.value)}>
                            {Object.entries(RULE_ACTIONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                          </select>
                        </label>
                      </div>
                      {!rule.enabled && <span className="priority-rules-row-note">已停用，不参与新邮件匹配</span>}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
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
