import React, { useEffect, useMemo, useRef, useState } from "react";

type ProtectIconKind =
  | "alert"
  | "check"
  | "history"
  | "info"
  | "mail"
  | "plus"
  | "refresh"
  | "undo"
  | "shieldAlert"
  | "shieldCheck"
  | "trash"
  | "upload";

function ProtectIcon({ kind, size = 14 }: { kind: ProtectIconKind; size?: number }) {
  switch (kind) {
    case "alert":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      );
    case "check":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "history":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M12 7v5l4 2" />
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
    case "mail":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect width="20" height="16" x="2" y="4" rx="2" />
          <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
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
    case "undo":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 7v6h6" />
          <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
        </svg>
      );
    case "shieldAlert":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
      );
    case "shieldCheck":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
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
    case "upload":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
      );
  }
}

import "../styles/protected-recipients.css";
import { ProtectedRecipientsSnapshot } from "../types";
import { ConfirmModal } from "./ConfirmModal";
import { PageHeaderPortal } from "./ui";

const LOAD_ERROR_MESSAGE = "收件人保护名单暂时无法读取，当前为只读状态。";
const SAVE_ERROR_MESSAGE = "保存保护名单失败，请稍后重试。";
const RESTORE_ERROR_MESSAGE = "恢复历史版本失败，请稍后重试。";
const INITIALIZE_ERROR_MESSAGE = "初始化默认保护名单失败，请稍后重试。";
const ADD_ERROR_MESSAGE = "请输入完整的邮箱地址，例如 name@example.com。";
const DUPLICATE_ERROR_MESSAGE = "这个邮箱已经在名单里了。";
const EMPTY_CONFIRM_MESSAGE = "保存后名单会变成空的：任何收件人都会不加确认直接发送。确认要清空吗？";
const RENDER_LIMIT = 300;
/** The read endpoint returns the operator's real addresses, so it is UI-header gated. */
const UI_HEADERS = { "x-zymail-ui": "1" } as const;

const SCOPE_NOTICE = "名单只影响发送确认：命中名单的收件人在真正发出前需要你再确认一次，不是禁止发送。";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatAvatarInitial(entry: string): string {
  const local = entry.split("@")[0]?.trim() || entry.trim();
  const char = local.match(/[A-Za-z0-9\u4e00-\u9fa5]/)?.[0] || local[0] || "@";
  return char.toUpperCase();
}

function extractEntryDomain(entry: string): string | null {
  const atIndex = entry.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === entry.length - 1) return null;
  return entry.slice(atIndex + 1).toLowerCase();
}

/** Mirror the server's normalization so the UI never submits something it would reject. */
export function normalizeEntry(raw: string): string {
  const trimmed = raw.trim();
  const bracketed = trimmed.match(/<([^<>]+)>$/);
  return (bracketed ? bracketed[1] : trimmed).trim().toLowerCase();
}

export function isValidEntry(value: string): boolean {
  return value.length > 0 && value.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(value);
}

const beijingDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Expiry is fail-closed (an expired list blocks sending), so the date has to be visible
 * instead of only discoverable from the red banner that appears after it passed.
 */
export function formatExpiryDate(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  const parts = beijingDateFormatter.formatToParts(parsed);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  if (!byType.year || !byType.month || !byType.day) return null;
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function parseSnapshot(value: unknown): ProtectedRecipientsSnapshot {
  if (
    !isRecord(value) ||
    value.schema_version !== 1 ||
    typeof value.available !== "boolean" ||
    typeof value.status !== "string" ||
    !Array.isArray(value.recipients) ||
    !value.recipients.every((item) => typeof item === "string")
  ) {
    throw new Error("invalid snapshot");
  }
  return {
    schema_version: 1,
    available: value.available,
    status: value.status as ProtectedRecipientsSnapshot["status"],
    policy_version: typeof value.policy_version === "string" ? value.policy_version : null,
    expires_at: typeof value.expires_at === "string" ? value.expires_at : null,
    profile_present: value.profile_present === true,
    recipients: value.recipients as string[],
    history: Array.isArray(value.history) ? (value.history as string[]) : [],
  };
}

async function readSnapshotResponse(response: Response): Promise<ProtectedRecipientsSnapshot> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("invalid response");
  }
  if (!response.ok) throw new Error(response.status === 409 ? "conflict" : "request failed");
  return parseSnapshot(payload);
}

export function ProtectedRecipientsPanel({
  onNavigationGuardChange,
  embedded = false,
}: {
  onNavigationGuardChange?: (guard: (() => Promise<boolean>) | null) => void;
  embedded?: boolean;
} = {}) {

  const [snapshot, setSnapshot] = useState<ProtectedRecipientsSnapshot | null>(null);
  const [draft, setDraft] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [policyMissing, setPolicyMissing] = useState(false);
  const [policyInvalid, setPolicyInvalid] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [newEntry, setNewEntry] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [pendingEmptySave, setPendingEmptySave] = useState(false);
  const [reloadHint, setReloadHint] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchInput, setBatchInput] = useState("");
  const [batchSummary, setBatchSummary] = useState<{ added: number; duplicates: number; invalid: number } | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(RENDER_LIMIT);
  const [lastRemoved, setLastRemoved] = useState<string | null>(null);
  const [confirmLeaveDraft, setConfirmLeaveDraft] = useState(false);
  const pendingExternalNavigationRef = useRef<((allowed: boolean) => void) | null>(null);
  const navigationPromptRef = useRef(false);
  const navigationDirtyRef = useRef(false);
  const navigationBusyRef = useRef(false);
  const mounted = useRef(true);
  const addInputRef = useRef<HTMLInputElement>(null);

  const loadSnapshot = async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const next = await fetch("/api/protected-recipients", { headers: UI_HEADERS }).then(readSnapshotResponse);
      if (!mounted.current) return;
      setSnapshot(next);
      setDraft([...next.recipients]);
      setUnavailable(!next.available);
      setPolicyInvalid(!next.available && next.status === "invalid");
      setPolicyMissing(!next.available && next.status !== "invalid");
      setConflictMessage(null);
      setSuccessMessage(null);
      setReloadHint(false);
      setPendingEmptySave(false);
      setAddError(null);
      setNewEntry("");
      setVisibleLimit(RENDER_LIMIT);
      setLastRemoved(null);
      setBatchSummary(null);
    } catch {
      if (!mounted.current) return;
      setUnavailable(true);
      setPolicyMissing(false);
      setPolicyInvalid(false);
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

  // Sorting a 10,000-entry list on every render is visible lag; the saved list only changes
  // when a new snapshot arrives, so both sides are memoized.
  const savedKey = useMemo(() => (snapshot ? [...snapshot.recipients].sort().join("\n") : ""), [snapshot]);
  const draftKey = useMemo(() => [...draft].sort().join("\n"), [draft]);
  const isDirty = snapshot !== null && savedKey !== draftKey;
  const expired = snapshot?.status === "expired";
  const canEdit = !loading && !saving && !initializing && !unavailable && snapshot !== null && snapshot.available && !expired;
  const expiresAtLabel = formatExpiryDate(snapshot?.expires_at);
  navigationDirtyRef.current = isDirty;
  navigationBusyRef.current = saving || initializing || restoring !== null;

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

  const addEntry = () => {
    const normalized = normalizeEntry(newEntry);
    if (!isValidEntry(normalized)) {
      setAddError(ADD_ERROR_MESSAGE);
      return;
    }
    if (draft.some((entry) => entry.toLowerCase() === normalized)) {
      setAddError(DUPLICATE_ERROR_MESSAGE);
      return;
    }
    setDraft((current) => [...current, normalized].sort());
    setNewEntry("");
    setAddError(null);
    setSuccessMessage(null);
    setConflictMessage(null);
    addInputRef.current?.focus();
  };

  const removeEntry = (entry: string) => {
    setDraft((current) => current.filter((item) => item !== entry));
    setLastRemoved(entry);
    setSuccessMessage(null);
    setConflictMessage(null);
  };

  const undoRemoveEntry = () => {
    if (!lastRemoved) return;
    const target = lastRemoved;
    setDraft((current) => (current.includes(target) ? current : [...current, target].sort()));
    setLastRemoved(null);
  };

  const handleBatchImport = () => {
    if (!canEdit) return;
    const tokens = batchInput
      .split(/[\r\n,;，；]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;

    const existing = new Set(draft.map((item) => item.toLowerCase()));
    const addedList: string[] = [];
    let duplicates = 0;
    let invalid = 0;

    for (const token of tokens) {
      const normalized = normalizeEntry(token);
      if (!isValidEntry(normalized)) {
        invalid += 1;
        continue;
      }
      if (existing.has(normalized)) {
        duplicates += 1;
        continue;
      }
      existing.add(normalized);
      addedList.push(normalized);
    }

    if (addedList.length > 0) {
      setDraft((current) => [...current, ...addedList].sort());
      setSuccessMessage(null);
      setConflictMessage(null);
      setLastRemoved(null);
    }
    setBatchSummary({ added: addedList.length, duplicates, invalid });
    if (addedList.length > 0 && invalid === 0) {
      setBatchInput("");
    }
  };

  /** Re-read the authoritative list after any mutation. */
  const refresh = async () => {
    const next = await fetch("/api/protected-recipients", { headers: UI_HEADERS }).then(readSnapshotResponse);
    if (!mounted.current) return next;
    setSnapshot(next);
    setDraft([...next.recipients]);
    setUnavailable(!next.available);
    setPolicyInvalid(!next.available && next.status === "invalid");
    setPolicyMissing(!next.available && next.status !== "invalid");
    return next;
  };

  /**
   * The write already succeeded when this runs, so a failed re-read must not be reported as a
   * failed save: that made operators save twice and collide with the version they had just
   * published. The confirmed result becomes the new baseline and a reload is offered instead.
   */
  const adoptConfirmedSave = (recipients: string[], version: string | null) => {
    setSnapshot((current) => (current
      ? { ...current, available: true, status: "ready", recipients: [...recipients].sort(), policy_version: version ?? current.policy_version }
      : current));
    setDraft([...recipients].sort());
    setUnavailable(false);
    setPolicyMissing(false);
    setPolicyInvalid(false);
    setReloadHint(true);
  };

  const submit = async (recipients: string[]) => {
    if (!snapshot || !isDirty || !canEdit) return;
    setSaving(true);
    setErrorMessage(null);
    setConflictMessage(null);
    setSuccessMessage(null);
    setPendingEmptySave(false);
    try {
      const response = await fetch("/api/protected-recipients", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ policy_version: snapshot.policy_version, recipients: [...recipients].sort() }),
      });
      if (!response.ok) {
        if (response.status === 409) {
          setConflictMessage("名单已在别处更新，请重新加载最新名单后再决定是否重做修改。");
        } else {
          setErrorMessage(SAVE_ERROR_MESSAGE);
        }
        return;
      }
      const result = await response.json();
      const version = typeof result?.policy_version === "string" ? result.policy_version : null;
      try {
        const next = await refresh();
        setReloadHint(false);
        setSuccessMessage(`已保存，当前版本 ${next?.policy_version ?? version ?? "已更新"}，下一次发送立即生效。`);
      } catch {
        adoptConfirmedSave(recipients, version);
        setSuccessMessage(`已保存${version ? `，当前版本 ${version}` : ""}，但重新读取名单失败，请点「重新加载名单」确认。`);
      }
    } catch {
      setErrorMessage(SAVE_ERROR_MESSAGE);
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (!snapshot || !isDirty || !canEdit) return;
    // An empty list is valid on the server, but it removes the protection for everyone still
    // in the saved list, so it is confirmed explicitly instead of by a single click.
    if (draft.length === 0 && snapshot.recipients.length > 0) {
      setPendingEmptySave(true);
      setSuccessMessage(null);
      setConflictMessage(null);
      return;
    }
    await submit(draft);
  };

  const restore = async (version: string) => {
    setRestoring(version);
    setErrorMessage(null);
    setConflictMessage(null);
    setSuccessMessage(null);
    setReloadHint(false);
    try {
      const response = await fetch("/api/protected-recipients/rollback", {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ version }),
      });
      if (!response.ok) {
        if (response.status === 409) {
          setConflictMessage("名单已在别处更新，请重新加载最新名单后再决定是否恢复。");
        } else {
          setErrorMessage(RESTORE_ERROR_MESSAGE);
        }
        return;
      }
      const result = await response.json();
      const rolledBackVersion = typeof result?.policy_version === "string" ? result.policy_version : version;
      try {
        await refresh();
        setReloadHint(false);
        setSuccessMessage(`已恢复到版本 ${rolledBackVersion}。`);
      } catch {
        adoptConfirmedSave(Array.isArray(result?.recipients) ? result.recipients : draft, rolledBackVersion);
        setSuccessMessage(`已恢复到版本 ${rolledBackVersion}，但重新读取名单失败，请点「重新加载名单」确认。`);
      }
    } catch {
      setErrorMessage(RESTORE_ERROR_MESSAGE);
    } finally {
      setRestoring(null);
    }
  };

  const initializeDefaultPolicy = async () => {
    setInitializing(true);
    setErrorMessage(null);
    setConflictMessage(null);
    setSuccessMessage(null);
    setReloadHint(false);
    try {
      const response = await fetch("/api/protected-recipients/initialize", {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: "{}",
      });
      if (!response.ok) {
        if (response.status === 409) {
          setConflictMessage("本机策略状态已变化，请重新检查后再试。");
        } else {
          setErrorMessage(INITIALIZE_ERROR_MESSAGE);
        }
        return;
      }
      const result = await response.json();
      const version = typeof result?.policy_version === "string" ? result.policy_version : "1.0.0";
      try {
        await refresh();
        setReloadHint(false);
        setSuccessMessage(`已初始化默认空名单（版本 ${version}），现在可以正常发信或添加受保护收件人。`);
      } catch {
        adoptConfirmedSave([], version);
        setSuccessMessage(`已初始化默认空名单（版本 ${version}），但重新读取名单失败，请点「重新加载名单」确认。`);
      }
    } catch {
      setErrorMessage(INITIALIZE_ERROR_MESSAGE);
    } finally {
      if (mounted.current) setInitializing(false);
    }
  };

  const rendered = draft.slice(0, visibleLimit);

  const topbarHeading = (
    <div className="protected-recipients-title-row ui-header-leading">
      <h1 id="protected-recipients-title" className="protected-recipients-topbar-title ui-header-title">收件人保护</h1>
      {snapshot?.policy_version && (
        <span className="protected-recipients-version ui-header-pill" data-tabular="true">策略版本 v{snapshot.policy_version}</span>
      )}
      {expiresAtLabel && (
        <span className={`protected-recipients-version ui-header-pill protected-recipients-version--expiry${expired ? " is-expired" : ""}`} data-tabular="true">
          {expired ? "已于 " : "有效期至 "}{expiresAtLabel}
        </span>
      )}
      {isDirty && (
        <span className="protected-recipients-dirty ui-header-pill" role="status">有未保存更改</span>
      )}
    </div>
  );

  const topbarActions = (
    <div className="protected-recipients-save-actions">
      <button
        type="button"
        className="btn btn-sm btn-secondary"
        disabled={!canEdit || !isDirty}
        onClick={() => {
          if (snapshot) {
            setDraft([...snapshot.recipients]);
            setSuccessMessage(null);
            setConflictMessage(null);
            setAddError(null);
            setPendingEmptySave(false);
            setLastRemoved(null);
          }
        }}
      >
        取消
      </button>
      <button
        type="button"
        className="btn btn-sm btn-primary protected-recipients-save-button"
        disabled={!canEdit || !isDirty}
        aria-busy={saving}
        onClick={() => void save()}
      >
        {saving && <span className="protected-recipients-spinner" aria-hidden="true" />}
        {saving ? "保存中…" : "保存更改"}
      </button>
    </div>
  );

  const HeroHeading = embedded ? "h4" : "h2";
  const SubHeading = embedded ? "h4" : "h3";

  return (
    <section className="protected-recipients-container" aria-labelledby="protected-recipients-title" aria-busy={loading}>
      {embedded ? (
        <div className="settings-inline-toolbar" data-testid="protected-recipients-inline-toolbar">
          <div className="settings-inline-toolbar__meta">
            <h3 id="protected-recipients-title" className="sr-only">收件人保护</h3>
            {snapshot?.policy_version && (
              <span className="protected-recipients-version ui-header-pill" data-tabular="true">策略版本 v{snapshot.policy_version}</span>
            )}
            {expiresAtLabel && (
              <span className={`protected-recipients-version ui-header-pill protected-recipients-version--expiry${expired ? " is-expired" : ""}`} data-tabular="true">
                {expired ? "已于 " : "有效期至 "}{expiresAtLabel}
              </span>
            )}
            {isDirty ? (
              <span className="protected-recipients-dirty ui-header-pill" role="status">有未保存更改</span>
            ) : (
              <span data-tabular="true">共 {draft.length} 位保护对象</span>
            )}
          </div>
          {topbarActions}
        </div>
      ) : (
        <PageHeaderPortal leading={topbarHeading} trailing={topbarActions} className="protected-recipients-header" />
      )}

      <div className="protected-recipients-canvas archetype-canvas" data-canvas-size="sm">
        {/* Layer 1: Overview & Quick-Add Hero Card */}
        <section className={`protected-recipients-hero-card${expired ? " is-expired" : ""}`} aria-label="发送安全概览与操作">
          <div className="protected-recipients-hero-main">
            <div className={`protected-recipients-hero-badge${expired ? " is-expired" : ""}`} aria-hidden="true">
              {expired ? <ProtectIcon kind="shieldAlert" size={20} /> : <ProtectIcon kind="shieldCheck" size={20} />}
            </div>
            <div className="protected-recipients-hero-copy">
              <HeroHeading className="protected-recipients-hero-title">重要收件人发送前二次确认</HeroHeading>
              <p className="protected-recipients-description">
                维护一份名单。发信时如果收件人在名单里，系统会先拦一下让你确认，确认后才发出。
              </p>
              <p className="protected-recipients-note" role="note">
                <ProtectIcon kind="info" size={13} />
                <span>{SCOPE_NOTICE}</span>
              </p>
            </div>
          </div>

          <div className="protected-recipients-hero-footer">
            <div className="protected-recipients-add">
              <div className="protected-recipients-add-row">
                <label className="sr-only" htmlFor="protected-recipients-new-entry">
                  添加到名单
                </label>
                <input
                  id="protected-recipients-new-entry"
                  ref={addInputRef}
                  className="protected-recipients-control protected-recipients-add-input"
                  type="text"
                  inputMode="email"
                  autoComplete="off"
                  placeholder="输入完整邮箱，例如 name@example.com"
                  value={newEntry}
                  disabled={!canEdit}
                  aria-invalid={addError ? "true" : "false"}
                  aria-describedby="protected-recipients-add-help"
                  onChange={(event) => {
                    setNewEntry(event.target.value);
                    setAddError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addEntry();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-sm btn-secondary protected-recipients-add-button"
                  disabled={!canEdit || !newEntry.trim()}
                  onClick={addEntry}
                >
                  <ProtectIcon kind="plus" size={14} />
                  添加
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost protected-recipients-batch-btn"
                  aria-expanded={batchOpen}
                  disabled={!canEdit}
                  onClick={() => setBatchOpen((open) => !open)}
                >
                  <ProtectIcon kind="upload" size={13} />
                  {batchOpen ? "收起批量导入" : "批量导入"}
                </button>
                <div className="protected-recipients-summary" aria-label="名单统计">
                  <span className="protected-recipients-stat-chip" data-tabular="true">
                    <strong>{draft.length} 人</strong>
                  </span>
                </div>
              </div>
              <small
                id="protected-recipients-add-help"
                className={addError ? "protected-recipients-add-error" : "protected-recipients-add-help"}
                role={addError ? "alert" : undefined}
              >
                {addError || (policyMissing ? "请先点击下方「初始化空名单」启用编辑。" : "只能填完整邮箱地址，不支持“整个公司域名”这种写法。")}
              </small>
              {batchOpen && (
                <div className="protected-recipients-batch-box">
                  <label htmlFor="protected-recipients-batch-input" className="protected-recipients-batch-label">
                    批量粘贴邮箱（支持换行、逗号或分号分隔）
                  </label>
                  <textarea
                    id="protected-recipients-batch-input"
                    className="protected-recipients-control protected-recipients-batch-textarea"
                    rows={4}
                    placeholder={"alice@example.com\nbob@example.com, carol@example.com"}
                    value={batchInput}
                    disabled={!canEdit}
                    onChange={(event) => setBatchInput(event.target.value)}
                  />
                  <div className="protected-recipients-batch-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={!canEdit || !batchInput.trim()}
                      onClick={handleBatchImport}
                    >
                      解析并导入
                    </button>
                    {batchSummary && (
                      <span className="protected-recipients-batch-summary" role="status">
                        新增 {batchSummary.added} 条 / 跳过重复 {batchSummary.duplicates} 条 / 格式无效 {batchSummary.invalid} 条
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Feedback Banners */}
        <div className="protected-recipients-feedback" aria-live="polite" aria-atomic="true">
          {expired && (
            <div className="protected-recipients-banner protected-recipients-banner--error" role="alert">
              <ProtectIcon kind="alert" size={15} />
              <span>当前名单已过有效期，发送已被完全阻止。请联系管理员换取新的策略包后再编辑。</span>
            </div>
          )}
          {errorMessage && (
            <div className="protected-recipients-banner protected-recipients-banner--error" role="alert">
              <ProtectIcon kind="alert" size={15} />
              <span>{errorMessage}</span>
            </div>
          )}
          {conflictMessage && (
            <div className="protected-recipients-banner protected-recipients-banner--conflict" role="alert">
              <ProtectIcon kind="refresh" size={15} />
              <span>{conflictMessage}</span>
              <button type="button" className="btn btn-xs btn-secondary protected-recipients-banner-action" onClick={() => void loadSnapshot()}>
                重新加载最新名单
              </button>
            </div>
          )}
          {successMessage && (
            <div className="protected-recipients-banner protected-recipients-banner--success" role="status">
              <ProtectIcon kind="check" size={15} />
              <span>{successMessage}</span>
              {reloadHint && (
                <button type="button" className="btn btn-xs btn-secondary protected-recipients-banner-action" onClick={() => void loadSnapshot()}>
                  重新加载名单
                </button>
              )}
            </div>
          )}
          {pendingEmptySave && (
            <div className="protected-recipients-banner protected-recipients-banner--conflict" role="alert">
              <ProtectIcon kind="alert" size={15} />
              <span>{EMPTY_CONFIRM_MESSAGE}</span>
              <div className="protected-recipients-banner-actions">
                <button type="button" className="btn btn-xs btn-danger" onClick={() => void submit(draft)}>
                  确认清空并保存
                </button>
                <button type="button" className="btn btn-xs btn-secondary" onClick={() => setPendingEmptySave(false)}>
                  取消
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Loading & Unavailable States */}
        {loading && (
          <div className="protected-recipients-state" role="status">
            <span className="protected-recipients-spinner" aria-hidden="true" />
            <span>正在读取名单…</span>
          </div>
        )}

        {!loading && policyMissing && (
          <div className="protected-recipients-state" role="status">
            <ProtectIcon kind="info" size={18} />
            <div className="protected-recipients-state-copy">
              <strong>本机还没有收件人保护策略</strong>
              <span>公开版桌面端可一键初始化默认空名单以启用编辑和发信；若组织提供了统一策略包，也可安装后点击重新检查。</span>
            </div>
            <div className="protected-recipients-state-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={initializing}
                onClick={() => void initializeDefaultPolicy()}
              >
                {initializing && <span className="protected-recipients-spinner" aria-hidden="true" />}
                {initializing ? "初始化中…" : "初始化空名单"}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                disabled={initializing}
                onClick={() => void loadSnapshot()}
              >
                重新检查
              </button>
            </div>
          </div>
        )}

        {!loading && policyInvalid && (
          <div className="protected-recipients-state protected-recipients-state--error" role="alert">
            <ProtectIcon kind="alert" size={18} />
            <div className="protected-recipients-state-copy">
              <strong>本机收件人保护策略已损坏或格式无效</strong>
              <span>为避免跳过发信保护，系统不会自动覆盖异常策略文件。请修复或重新安装策略包后点击重新检查。</span>
            </div>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => void loadSnapshot()}>
              重新检查
            </button>
          </div>
        )}

        {!loading && unavailable && !policyMissing && !policyInvalid && (
          <div className="protected-recipients-state protected-recipients-state--error" role="status">
            <ProtectIcon kind="alert" size={18} />
            <div className="protected-recipients-state-copy">
              <strong>暂时无法读取名单</strong>
              <span>请检查 WebUI 服务状态后重试。</span>
            </div>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => void loadSnapshot()}>
              重新加载
            </button>
          </div>
        )}

        {/* Layer 2: Recipient Inset List */}
        {!loading && snapshot?.available && (
          <section className="protected-recipients-section" aria-label="受保护名单">
            {lastRemoved && (
              <div className="protected-recipients-banner protected-recipients-banner--undo" role="status">
                <ProtectIcon kind="undo" size={14} />
                <span>已从草稿移除 {lastRemoved}。</span>
                <button
                  type="button"
                  className="btn btn-xs btn-secondary protected-recipients-banner-action"
                  disabled={!canEdit}
                  onClick={undoRemoveEntry}
                >
                  撤销移除
                </button>
              </div>
            )}

            <div className="protected-recipients-section-head">
              <div className="protected-recipients-section-title-group">
                <SubHeading className="protected-recipients-section-title">名单</SubHeading>
                <span className="protected-recipients-section-hint">发信前命中的收件人会要求你二次确认</span>
              </div>
            </div>

            {draft.length === 0 ? (
              <div className="protected-recipients-empty" role="status">
                <div className="protected-recipients-empty-icon" aria-hidden="true">
                  <ProtectIcon kind="shieldCheck" size={20} />
                </div>
                <strong>名单是空的</strong>
                <span>现在任何收件人都会不加确认直接发送。把需要保护的人加进来即可。</span>
              </div>
            ) : (
              <div className="protected-recipients-inset-group">
                <ul className="protected-recipients-list" aria-label="保护收件人名单">
                  {rendered.map((entry) => {
                    const domain = extractEntryDomain(entry);
                    return (
                    <li key={entry} className="protected-recipients-row" data-protected-recipient={entry}>
                      <span className="protected-recipients-avatar" aria-hidden="true">
                        {formatAvatarInitial(entry)}
                      </span>
                      <span className="protected-recipients-address">{entry}</span>
                      {domain && (
                        <span className="protected-recipients-domain-tag" title={`域名 ${domain}`}>
                          {domain}
                        </span>
                      )}
                      <button
                        type="button"
                        className="protected-recipients-remove"
                        aria-label={`从名单移除 ${entry}`}
                        disabled={!canEdit}
                        onClick={() => removeEntry(entry)}
                      >
                        <ProtectIcon kind="trash" size={13} />
                        移除
                      </button>
                    </li>
                    );
                  })}
                </ul>
                {draft.length > rendered.length && (
                  <div className="protected-recipients-overflow" role="status">
                    <span>已显示 {rendered.length} / {draft.length} 条。</span>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      onClick={() => setVisibleLimit((current) => current + RENDER_LIMIT)}
                    >
                      加载更多（剩余 {draft.length - rendered.length} 条）
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* Layer 3: Version History Inset Card */}
        {!loading && snapshot?.available && snapshot.history.length > 1 && (
          <section className="protected-recipients-section" aria-label="历史版本">
            <div className="protected-recipients-section-head">
              <div className="protected-recipients-section-title-group">
                <SubHeading className="protected-recipients-section-title">历史版本</SubHeading>
                <span className="protected-recipients-section-hint">每次保存都会留一版，改错了可以退回去</span>
              </div>
            </div>
            <div className="protected-recipients-inset-group">
              <ul className="protected-recipients-history-list">
                {snapshot.history.map((version) => (
                  <li key={version} className="protected-recipients-history-row">
                    <span className="protected-recipients-history-lead">
                      <ProtectIcon kind="history" size={14} />
                      <span className="protected-recipients-history-version" data-tabular="true">{version}</span>
                    </span>
                    {version === snapshot.policy_version ? (
                      <span className="protected-recipients-history-current">当前</span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary protected-recipients-restore"
                        disabled={!canEdit || restoring !== null}
                        aria-busy={restoring === version}
                        onClick={() => void restore(version)}
                      >
                        {restoring === version ? "恢复中…" : "恢复到此版本"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </section>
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
