import React, { useEffect, useRef, useState } from "react";
import { Callout, EmptyState, Switch } from "./ui";

type RuleIconKind =
  | "alert"
  | "arrowDown"
  | "arrowUp"
  | "check"
  | "grip"
  | "info"
  | "plus"
  | "refresh"
  | "sliders"
  | "trash"
  | "x";

function RuleIcon({ kind, size = 14 }: { kind: RuleIconKind; size?: number }) {
  switch (kind) {
    case "alert":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      );
    case "arrowDown":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 5v14" />
          <path d="m19 12-7 7-7-7" />
        </svg>
      );
    case "arrowUp":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m5 12 7-7 7 7" />
          <path d="M12 19V5" />
        </svg>
      );
    case "check":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "grip":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="9" cy="6" r="1.2" fill="currentColor" />
          <circle cx="15" cy="6" r="1.2" fill="currentColor" />
          <circle cx="9" cy="12" r="1.2" fill="currentColor" />
          <circle cx="15" cy="12" r="1.2" fill="currentColor" />
          <circle cx="9" cy="18" r="1.2" fill="currentColor" />
          <circle cx="15" cy="18" r="1.2" fill="currentColor" />
        </svg>
      );
    case "info":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10" />
          <path d="M12 16v-4" />
          <path d="M12 8h.01" />
        </svg>
      );
    case "plus":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5 12h14" />
          <path d="M12 5v14" />
        </svg>
      );
    case "refresh":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
          <path d="M16 16h5v5" />
        </svg>
      );
    case "sliders":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="21" x2="14" y1="4" y2="4" />
          <line x1="10" x2="3" y1="4" y2="4" />
          <line x1="21" x2="12" y1="12" y2="12" />
          <line x1="8" x2="3" y1="12" y2="12" />
          <line x1="21" x2="16" y1="20" y2="20" />
          <line x1="12" x2="3" y1="20" y2="20" />
          <line x1="14" x2="14" y1="2" y2="6" />
          <line x1="8" x2="8" y1="10" y2="14" />
          <line x1="16" x2="16" y1="18" y2="22" />
        </svg>
      );
    case "trash":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 6h18" />
          <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
          <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
        </svg>
      );
    case "x":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </svg>
      );
  }
}
import {
  PriorityLevel,
  PriorityRule,
  PriorityRuleMatch,
  PriorityRuleType,
  PriorityRulesSnapshot,
} from "../types";

import { ConfirmModal } from "./ConfirmModal";
import { PageHeaderPortal } from "./ui";
import { PriorityRulesHistoryPanel } from "./PriorityRulesHistoryPanel";

const LOAD_ERROR_MESSAGE = "优先级规则暂时无法读取，当前为只读状态。";
const SAVE_ERROR_MESSAGE = "保存优先级规则失败，请稍后重试。";
const MAILBOX_ADDRESS = /^[^\s\p{Cc}<>@,;]+@[^\s\p{Cc}<>@,;]+$/u;

function semanticRuleKey(rule: Pick<PriorityRule, "type" | "match" | "pattern">): string {
  return [rule.type, rule.match, rule.pattern]
    .map((value) => String(value).trim().toLowerCase())
    .join("\u0000");
}

function validateRuleDrafts(rules: PriorityRule[]): Map<string, string> {
  const errors = new Map<string, string>();
  const keyOwners = new Map<string, string[]>();
  for (const rule of rules) {
    const trimmed = rule.pattern.trim();
    if (!trimmed) {
      errors.set(rule.id, "匹配内容不能为空。");
      continue;
    }
    if (rule.type === "sender" && rule.match === "exact" && !MAILBOX_ADDRESS.test(trimmed)) {
      errors.set(rule.id, "请输入完整的邮箱地址（例如 alice@example.com）。");
      continue;
    }
    const key = semanticRuleKey({ type: rule.type, match: rule.match, pattern: trimmed });
    const owners = keyOwners.get(key) ?? [];
    owners.push(rule.id);
    keyOwners.set(key, owners);
  }
  for (const owners of keyOwners.values()) {
    if (owners.length > 1) {
      for (const id of owners) {
        if (!errors.has(id)) {
          errors.set(id, "与其他规则重复，请修改或移除重复项。");
        }
      }
    }
  }
  return errors;
}
const RULE_ACTIONS = {
  P0: "固定为 紧急",
  P1: "固定为 重要",
  P2: "固定为 常规",
  watch: "关注（至少重要）",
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
  embedded = false,
}: {
  onHistoryApplied?: () => void;
  onNavigationGuardChange?: (guard: (() => Promise<boolean>) | null) => void;
  embedded?: boolean;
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
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const draggedRuleRef = useRef<string | null>(null);
  const draftSequence = useRef(0);
  const mounted = useRef(true);
  const composerRef = useRef<HTMLElement>(null);
  const newRulePatternRef = useRef<HTMLInputElement>(null);
  const successTimerRef = useRef<number | null>(null);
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
    if (newRuleDraft) {
      composerRef.current?.scrollIntoView?.({ block: "nearest" });
      newRulePatternRef.current?.focus();
    }
  }, [newRuleDraft?.type]);

  useEffect(() => {
    if (!successMessage) return undefined;
    if (successTimerRef.current !== null) window.clearTimeout(successTimerRef.current);
    successTimerRef.current = window.setTimeout(() => {
      setSuccessMessage(null);
      successTimerRef.current = null;
    }, 3500);
    return () => {
      if (successTimerRef.current !== null) {
        window.clearTimeout(successTimerRef.current);
        successTimerRef.current = null;
      }
    };
  }, [successMessage]);

  const ruleErrors = validateRuleDrafts(draftRules);
  const isDirty = serverSnapshot !== null && JSON.stringify(serverSnapshot.rules) !== JSON.stringify(draftRules);
  const enabledRuleCount = draftRules.filter((rule) => rule.enabled).length;
  const rulesReady = !loading && !saving && !unavailable && serverSnapshot !== null && !serverSnapshot.degraded;
  const canEdit = rulesReady && !historyApplying;
  const hasDraft = isDirty || newRuleDraft !== null || pendingDeleteId !== null;
  const hasRuleErrors = ruleErrors.size > 0;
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
    if (newRuleDraft.type === "sender" && !MAILBOX_ADDRESS.test(pattern)) {
      setNewRuleError("请输入完整的发件人邮箱地址（例如 alice@example.com）。");
      return;
    }
    const candidateKey = semanticRuleKey({
      type: newRuleDraft.type,
      match: newRuleDraft.type === "sender" ? "exact" : "contains",
      pattern,
    });
    if (draftRules.some((existing) => semanticRuleKey(existing) === candidateKey)) {
      setNewRuleError("草稿中已存在相同类型与匹配内容的规则。");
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
      return moveRule(current, sourceId, targetIndex);
    });
    draggedRuleRef.current = null;
    setDragOverId(null);
    setDraftMessage(null);
    setSuccessMessage(null);
    setConflictMessage(null);
  };

  const save = async (): Promise<number | null> => {
    if (!serverSnapshot || !isDirty || !canEdit || pendingDeleteId !== null || hasRuleErrors) return null;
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
        } else if (response.status === 400) {
          const payload = await response.json().catch(() => null) as { code?: string } | null;
          setErrorMessage(
            payload?.code === "INVALID_PRIORITY_RULES"
              ? "部分规则格式无效或存在重复，请检查标红行后重试。"
              : SAVE_ERROR_MESSAGE,
          );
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

  const topbarHeading = (
    <div className="priority-rules-title-row ui-header-leading">
      <h1 id="priority-rules-title" className="priority-rules-topbar-title ui-header-title">优先级规则</h1>
      {serverSnapshot && (
        <span className="priority-rules-revision ui-header-pill" data-tabular="true">修订 v{serverSnapshot.revision}</span>
      )}
      {isDirty && (
        <span className="priority-rules-dirty-indicator ui-header-pill" role="status">有未保存更改</span>
      )}
    </div>
  );

  const topbarActions = (
    <div className="priority-rules-save-actions">
      <button
        type="button"
        onClick={() => {
          if (serverSnapshot) {
            setDraftRules(cloneRules(serverSnapshot.rules));
            setErrorMessage(null);
            setConflictMessage(null);
            setSuccessMessage(null);
            setDraftMessage(null);
            setPendingDeleteId(null);
            setNewRuleDraft(null);
            setNewRuleError(null);
          }
        }}
        disabled={!canEdit || !isDirty || pendingDeleteId !== null}
        className="btn btn-sm btn-secondary"
      >
        取消
      </button>
      <button
        type="button"
        onClick={() => void save()}
        disabled={!canEdit || !isDirty || pendingDeleteId !== null || hasRuleErrors}
        aria-busy={saving}
        className="btn btn-sm btn-primary priority-rules-save-button"
      >
        {saving && <span className="priority-rules-spinner" aria-hidden="true" />}
        {saving ? "保存中…" : "保存更改"}
      </button>
    </div>
  );

  const HeroHeading = embedded ? "h4" : "h2";
  const SubHeading = embedded ? "h4" : "h3";

  return (
    <section className="priority-rules-container" aria-labelledby="priority-rules-title" aria-busy={loading}>
      {embedded ? (
        <div className="settings-inline-toolbar" data-testid="priority-rules-inline-toolbar">
          <div className="settings-inline-toolbar__meta">
            <h3 id="priority-rules-title" className="sr-only">优先级规则</h3>
            {serverSnapshot && (
              <span className="priority-rules-revision ui-header-pill" data-tabular="true">修订 v{serverSnapshot.revision}</span>
            )}
            <span data-tabular="true">共 {draftRules.length} 条规则</span>
            {isDirty ? (
              <span className="priority-rules-dirty-indicator ui-header-pill" role="status">有未保存更改</span>
            ) : (
              <span>已保存</span>
            )}
          </div>
          {topbarActions}
        </div>
      ) : (
        <PageHeaderPortal leading={topbarHeading} trailing={topbarActions} className="priority-rules-header" />
      )}

      <div className="priority-rules-canvas archetype-canvas" data-canvas-size="sm">
        {/* Layer 1: Overview & Quick Actions Card */}
        <section className="priority-rules-hero-card" aria-label="规则概览与操作">
          <div className="priority-rules-hero-main">
            <div className="priority-rules-hero-badge" aria-hidden="true">
              <RuleIcon kind="sliders" size={20} />
            </div>
            <div className="priority-rules-hero-copy">
              <HeroHeading className="priority-rules-hero-title">按列表顺序自动判定邮件优先级</HeroHeading>
              <p className="priority-rules-description">
                固定规则按列表顺序生效。本人未在收件人 To 中时，跳过该条「紧急」规则并继续匹配。
                没有适用的固定规则时，命中关注规则会将优先级提高到至少「重要」。
              </p>
            </div>
          </div>

          <div className="priority-rules-hero-footer">
            <div className="priority-rules-hero-meta">
              <div className="priority-rules-summary" data-rules-summary aria-label="规则统计">
                <span className="priority-rules-stat-chip" data-tabular="true">
                  <strong>{draftRules.length} 条</strong>规则
                </span>
                <span className="priority-rules-stat-dot" aria-hidden="true">·</span>
                <span className="priority-rules-stat-chip" data-tabular="true">
                  <strong>{enabledRuleCount} 条</strong>启用
                </span>
              </div>
              <p className="priority-rules-scope-note" role="note">
                <RuleIcon kind="info" size={13} />
                <span>规则保存后会用于新同步的邮件。历史入站邮件可先预览，再应用已保存的规则。</span>
              </p>
            </div>
            <div className="priority-rules-add-actions">
              <button
                type="button"
                onClick={() => openNewRule("sender")}
                disabled={!canEdit}
                className="btn btn-sm btn-secondary priority-rules-add-button"
              >
                <span aria-hidden="true">＋</span>
                新增发件人规则
              </button>
              <button
                type="button"
                onClick={() => openNewRule("keyword")}
                disabled={!canEdit}
                className="btn btn-sm btn-secondary priority-rules-add-button"
              >
                <span aria-hidden="true">＋</span>
                新增关键词规则
              </button>
            </div>
          </div>
        </section>

        {/* Feedback Banners */}
        <div className="priority-rules-feedback" data-rules-feedback aria-live="polite" aria-atomic="true">
          {serverSnapshot?.recovered_from_backup && (
            <Callout
              tone="warning"
              live="assertive"
              compact
              className="priority-rules-banner priority-rules-banner--warning"
              icon={<RuleIcon kind="alert" size={15} />}
            >
              规则文件已从备份恢复，请核对后再保存。
            </Callout>
          )}
          {serverSnapshot?.degraded && (
            <Callout
              tone="danger"
              live="assertive"
              compact
              className="priority-rules-banner priority-rules-banner--error"
              icon={<RuleIcon kind="alert" size={15} />}
            >
              规则文件处于降级状态，当前不可编辑。
            </Callout>
          )}
          {errorMessage && (
            <Callout
              tone="danger"
              live="assertive"
              compact
              className="priority-rules-banner priority-rules-banner--error"
              icon={<RuleIcon kind="alert" size={15} />}
              action={
                <button
                  type="button"
                  className="priority-rules-banner-dismiss"
                  aria-label="关闭提示"
                  onClick={() => setErrorMessage(null)}
                >
                  <RuleIcon kind="x" size={13} />
                </button>
              }
            >
              <span className="priority-rules-banner__text">{errorMessage}</span>
            </Callout>
          )}
          {hasRuleErrors && !errorMessage && (
            <Callout
              tone="danger"
              live="assertive"
              compact
              className="priority-rules-banner priority-rules-banner--error"
              icon={<RuleIcon kind="alert" size={15} />}
            >
              <span className="priority-rules-banner__text">存在 {ruleErrors.size} 条规则配置有误或重复，请先修正后再保存。</span>
            </Callout>
          )}
          {conflictMessage && (
            <Callout
              tone="warning"
              live="assertive"
              compact
              className="priority-rules-banner priority-rules-banner--conflict"
              icon={<RuleIcon kind="refresh" size={15} />}
              action={
                <button type="button" className="priority-rules-banner-action" onClick={() => void loadSnapshot()}>
                  重新加载最新规则
                </button>
              }
            >
              <span className="priority-rules-banner__text">{conflictMessage}</span>
            </Callout>
          )}
          {successMessage && (
            <Callout
              tone="success"
              live="polite"
              compact
              className="priority-rules-banner priority-rules-banner--success"
              icon={<RuleIcon kind="check" size={15} />}
              action={
                <button
                  type="button"
                  className="priority-rules-banner-dismiss"
                  aria-label="关闭提示"
                  onClick={() => setSuccessMessage(null)}
                >
                  <RuleIcon kind="x" size={13} />
                </button>
              }
            >
              <span className="priority-rules-banner__text">{successMessage}</span>
            </Callout>
          )}
          {draftMessage && (
            <Callout
              tone="info"
              live="polite"
              compact
              className="priority-rules-banner priority-rules-banner--info"
              icon={<RuleIcon kind="info" size={15} />}
              action={
                <button
                  type="button"
                  className="priority-rules-banner-dismiss"
                  aria-label="关闭提示"
                  onClick={() => setDraftMessage(null)}
                >
                  <RuleIcon kind="x" size={13} />
                </button>
              }
            >
              <span className="priority-rules-banner__text">{draftMessage}</span>
            </Callout>
          )}
        </div>

        {/* Inline New Rule Composer */}
        {newRuleDraft && (
          <section ref={composerRef} className="priority-rules-new-rule" data-new-rule aria-labelledby="priority-new-rule-title">
            <div className="priority-rules-new-rule-header">
              <div>
                <SubHeading id="priority-new-rule-title">新建{newRuleDraft.type === "sender" ? "发件人" : "关键词"}规则</SubHeading>
                <p className="priority-rules-new-rule-description">先填写条件，确认后加入当前草稿；保存后才会影响后续同步。</p>
              </div>
              <button
                type="button"
                className="btn btn-xs btn-ghost priority-rules-new-rule-close"
                data-new-rule-action="cancel"
                aria-label="取消新建规则"
                title="取消新建规则"
                onClick={closeNewRule}
              >
                <RuleIcon kind="x" size={15} />
              </button>
            </div>
            <div className="priority-rules-new-rule-fields">
              <label className="priority-rules-field priority-rules-field--pattern">
                <span>匹配内容</span>
                <input
                  ref={newRulePatternRef}
                  className="zy-input zy-input--sm priority-rules-control"
                  data-new-rule-field="pattern"
                  type="text"
                  inputMode={newRuleDraft.type === "sender" ? "email" : undefined}
                  autoComplete="off"
                  spellCheck={newRuleDraft.type === "sender" ? false : undefined}
                  value={newRuleDraft.pattern}
                  placeholder={newRuleGuidance?.placeholder}
                  aria-describedby={newRuleError ? "priority-new-rule-pattern-error priority-new-rule-pattern-help" : "priority-new-rule-pattern-help"}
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
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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
            {newRuleError && <p id="priority-new-rule-pattern-error" className="priority-rules-new-rule-error" role="alert">{newRuleError}</p>}
            <div className="priority-rules-new-rule-footer">
              <span>新规则默认启用；添加后仍需点击“保存更改”才会真正生效。</span>
              <div className="priority-rules-new-rule-actions">
                <button type="button" className="btn btn-sm btn-secondary" data-new-rule-action="cancel" onClick={closeNewRule}>取消</button>
                <button type="button" className="btn btn-sm btn-primary" data-new-rule-action="submit" disabled={!canEdit || !newRuleDraft.pattern.trim()} onClick={submitNewRule}>
                  <RuleIcon kind="plus" size={14} />
                  添加规则
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Loading & Error States */}
        {loading && (
          <div className="priority-rules-state priority-rules-state--loading" role="status">
            <span className="priority-rules-spinner" aria-hidden="true" />
            <span>正在加载规则…</span>
          </div>
        )}
        {!loading && unavailable && !serverSnapshot && (
          <div className="priority-rules-state priority-rules-state--error" role="status">
            <RuleIcon kind="alert" size={18} />
            <div className="priority-rules-state-copy">
              <strong>暂时无法加载规则</strong>
              <span>请检查 WebUI 服务状态后重试。</span>
            </div>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => void loadSnapshot()}>重新加载</button>
          </div>
        )}

        {/* Layer 2: Rule List (Grouped Inset List) */}
        {!loading && serverSnapshot && (
          <>
            <section className="priority-rules-section" aria-label="规则列表">
              <div className="priority-rules-section-head">
                <div className="priority-rules-section-title-group">
                  <SubHeading className="priority-rules-section-title">规则顺序</SubHeading>
                  <span className="priority-rules-section-hint">匹配到第一条适用的固定规则后即采用该等级</span>
                </div>
                <span className="priority-rules-order-hint">
                  <RuleIcon kind="grip" size={13} />
                  拖动或使用箭头排序
                </span>
              </div>

              {draftRules.length === 0 ? (
                <EmptyState
                  role="status"
                  className="priority-rules-empty-state"
                  icon={<RuleIcon kind="sliders" size={20} />}
                  title="暂无优先级规则"
                  description="添加发件人或关键词规则，让新同步的邮件自动进入合适的优先级。"
                />
              ) : (
                <div className="priority-rules-inset-group">
                  <ol aria-label="优先级规则列表" className="priority-rules-list">
                    {draftRules.map((rule, index) => {
                      const rowError = ruleErrors.get(rule.id) ?? null;
                      return (
                      <li
                        key={rule.id}
                        data-rule-row={rule.id}
                        data-rule-position={String(index + 1)}
                        data-rule-enabled={rule.enabled ? "true" : "false"}
                        aria-label={`第 ${index + 1} 条规则：${rule.pattern || "未填写匹配内容"}`}
                        className={`priority-rules-row${rule.enabled ? "" : " priority-rules-row--disabled"}${pendingDeleteId === rule.id ? " priority-rules-row--pending-delete" : ""}${dragOverId === rule.id ? " priority-rules-row--drag-over" : ""}${rowError ? " priority-rules-row--invalid" : ""}`}
                        draggable={canEdit && pendingDeleteId !== rule.id}
                        onDragStart={(event) => handleDragStart(event, rule.id)}
                        onDragEnter={(event) => {
                          if (!canEdit || !draggedRuleRef.current || draggedRuleRef.current === rule.id) return;
                          event.preventDefault();
                          setDragOverId(rule.id);
                        }}
                        onDragOver={(event) => {
                          if (!canEdit) return;
                          event.preventDefault();
                          if (draggedRuleRef.current && draggedRuleRef.current !== rule.id) {
                            setDragOverId(rule.id);
                          }
                        }}
                        onDragLeave={(event) => {
                          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                          setDragOverId((current) => (current === rule.id ? null : current));
                        }}
                        onDrop={(event) => handleDrop(event, rule.id)}
                        onDragEnd={() => {
                          draggedRuleRef.current = null;
                          setDragOverId(null);
                        }}
                      >
                        <div className="priority-rules-row-toolbar">
                          <div className="priority-rules-row-meta">
                            <span
                              aria-hidden="true"
                              title="拖动排序"
                              className={`priority-rules-drag-handle${canEdit ? "" : " priority-rules-drag-handle--disabled"}`}
                            >
                              <RuleIcon kind="grip" size={14} />
                            </span>
                            <span className="priority-rules-position" data-rule-position aria-label={`第 ${index + 1} 条`}>
                              {String(index + 1).padStart(2, "0")}
                            </span>
                            <Switch
                              checked={rule.enabled}
                              disabled={!canEdit}
                              aria-label="启用规则"
                              data-rule-field="enabled"
                              onChange={(event) => updateRule(rule.id, "enabled", event.target.checked)}
                            />
                            <span
                              className={`priority-rules-level-badge priority-rules-level-badge--${rule.level}`}
                              data-priority-level={rule.level}
                            >
                              {RULE_ACTIONS[rule.mode === "watch" ? "watch" : rule.level]}
                            </span>
                            <span className="priority-rules-type-badge">
                              {rule.type === "sender" ? "发件人" : "关键词"}
                            </span>
                            {rule.source === "legacy" && (
                              <span className="priority-rules-legacy-badge">旧版规则</span>
                            )}
                            {!rule.enabled && (
                              <span className="priority-rules-disabled-tag">已停用</span>
                            )}
                            {pendingDeleteId === rule.id && (
                              <span className="priority-rules-pending-delete-badge">待确认</span>
                            )}
                          </div>
                          <div className="priority-rules-row-actions">
                            {pendingDeleteId === rule.id ? (
                              <div className="priority-rules-delete-confirmation" role="group" aria-label="确认删除规则">
                                <span>确认移除这条规则？删除仅影响当前草稿，保存后才会生效。</span>
                                <button
                                  type="button"
                                  className="btn btn-xs btn-danger"
                                  data-rule-action="confirm-delete"
                                  onClick={() => confirmDeleteRule(rule.id)}
                                  autoFocus
                                >
                                  确认删除
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-xs btn-secondary"
                                  data-rule-action="cancel-delete"
                                  onClick={cancelDeleteRule}
                                >
                                  保留规则
                                </button>
                              </div>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  aria-label="规则上移"
                                  title="上移"
                                  disabled={!canEdit || index === 0}
                                  onClick={() => moveBy(rule.id, -1)}
                                  className="priority-rules-icon-button"
                                >
                                  <RuleIcon kind="arrowUp" size={13} />
                                </button>
                                <button
                                  type="button"
                                  aria-label="规则下移"
                                  title="下移"
                                  disabled={!canEdit || index === draftRules.length - 1}
                                  onClick={() => moveBy(rule.id, 1)}
                                  className="priority-rules-icon-button"
                                >
                                  <RuleIcon kind="arrowDown" size={13} />
                                </button>
                                <button
                                  type="button"
                                  aria-label="删除规则"
                                  title="删除规则"
                                  disabled={!canEdit}
                                  onClick={() => requestDeleteRule(rule.id)}
                                  className="priority-rules-delete-button"
                                >
                                  <RuleIcon kind="trash" size={13} />
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="priority-rules-fields">
                          <label className="priority-rules-field">
                            <span>规则类型</span>
                            <select
                              className="priority-rules-control"
                              aria-label="规则类型"
                              data-rule-field="type"
                              value={rule.type}
                              disabled={!canEdit}
                              onChange={(event) => updateRule(rule.id, "type", event.target.value)}
                            >
                              <option value="sender">发件人</option>
                              <option value="keyword">关键词</option>
                            </select>
                          </label>
                          <label className="priority-rules-field priority-rules-field--pattern">
                            <span>匹配内容</span>
                            <input
                              className="zy-input zy-input--sm priority-rules-control"
                              aria-label="规则模式"
                              aria-describedby={rowError ? `priority-rule-pattern-error-${rule.id}` : `priority-rule-pattern-help-${rule.id}`}
                              aria-invalid={rowError ? "true" : "false"}
                              data-rule-field="pattern"
                              type="text"
                              inputMode={rule.type === "sender" && rule.match === "exact" ? "email" : undefined}
                              autoComplete="off"
                              spellCheck={rule.type === "sender" ? false : undefined}
                              value={rule.pattern}
                              disabled={!canEdit}
                              placeholder={rule.type === "sender" ? "完整邮箱地址" : "主题或正文短语"}
                              onChange={(event) => updateRule(rule.id, "pattern", event.target.value)}
                              onInput={(event) => updateRule(rule.id, "pattern", event.currentTarget.value)}
                            />
                            {rowError ? (
                              <small id={`priority-rule-pattern-error-${rule.id}`} className="priority-rules-field-error" role="alert">
                                {rowError}
                              </small>
                            ) : (
                              <small id={`priority-rule-pattern-help-${rule.id}`}>{rulePatternHelp(rule)}</small>
                            )}
                          </label>
                          <label className="priority-rules-field">
                            <span>匹配方式</span>
                            <select
                              className="priority-rules-control"
                              aria-label="匹配方式"
                              data-rule-field="match"
                              value={rule.match}
                              disabled={!canEdit}
                              onChange={(event) => updateRule(rule.id, "match", event.target.value)}
                            >
                              {rule.type === "sender" && <option value="exact">邮箱地址精准匹配</option>}
                              {rule.type === "sender" && rule.source === "legacy" && <option value="contains">发件人文本包含</option>}
                              {rule.type === "keyword" && <option value="contains">主题和正文包含</option>}
                            </select>
                          </label>
                          <label className="priority-rules-field">
                            <span>规则动作</span>
                            <select
                              className={`priority-rules-control priority-rules-level-control priority-rules-level-control--${rule.level}`}
                              aria-label="规则动作"
                              data-rule-field="action"
                              value={rule.mode === "watch" ? "watch" : rule.level}
                              disabled={!canEdit}
                              onChange={(event) => updateRule(rule.id, "action", event.target.value)}
                            >
                              {Object.entries(RULE_ACTIONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                            </select>
                          </label>
                        </div>
                      </li>
                      );
                    })}
                  </ol>
                </div>
              )}
            </section>

            {/* Layer 3: History Recalculation (Below Rule List, Always Directly Interactive) */}
            <PriorityRulesHistoryPanel
              revision={serverSnapshot.revision}
              disabled={!rulesReady || hasDraft || conflictMessage !== null}
              hasDraft={hasDraft}
              onSaveAndPreview={isDirty && canEdit && pendingDeleteId === null && newRuleDraft === null && !hasRuleErrors ? save : undefined}
              onReloadRules={() => void loadSnapshot()}
              onApplyingChange={setHistoryApplying}
              onApplied={onHistoryApplied}
            />
          </>
        )}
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
