import React, { KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";

import { match as matchPinyin } from "pinyin-pro";

import type { ContactCandidate, ContactSearchResponse } from "../workspace/types";
import { UiIcon } from "./ui/SvgIcon";

export type RecipientField = "to" | "cc" | "bcc";

export type RecipientPickerApi = {
  contacts: (query: string, limit?: number, signal?: AbortSignal, context?: string[]) => Promise<ContactSearchResponse>;
};

type RecipientPickerProps = {
  field: RecipientField;
  label: string;
  values: string[];
  existingRecipients?: Partial<Record<RecipientField, string[]>>;
  contactLabels?: Readonly<Record<string, ContactCandidate>>;
  protectedRecipients?: ReadonlySet<string>;
  disabled?: boolean;
  api: RecipientPickerApi;
  onChange: (values: string[]) => void;
  onSelectCandidate?: (candidate: ContactCandidate) => void;
  onError?: (message: string | null) => void;
  onDraftChange?: (value: string) => void;
  resetKey?: number;
  placeholder?: string;
  renderActions?: React.ReactNode;
};

export type OrgRelation = {
  kind: "same" | "child" | "parent" | "sibling";
  label: string;
};

const RECIPIENT_SPLIT_PATTERN = /[,;，；\n]/u;
const EMAIL_PATTERN = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)*$/iu;
const FIELD_LABELS: Record<RecipientField, string> = { to: "收件人", cc: "抄送", bcc: "密送" };

export function normalizeRecipient(value: string): string | null {
  const trimmed = value.trim();
  const match = trimmed.match(/<([^<>]+)>$/u);
  const address = (match ? match[1] : trimmed).trim().toLowerCase();
  return EMAIL_PATTERN.test(address) ? address : null;
}

export function splitDraft(value: string): string[] {
  return value.split(/[,;，；\n]/u).map((item) => item.trim()).filter(Boolean);
}

function candidateLabel(candidate: ContactCandidate): string {
  return candidate.name.trim() || candidate.email;
}

function normalizeDeptSegments(dept?: string): string[] {
  return (dept || "").split("/").map((segment) => segment.trim()).filter(Boolean);
}

export function formatCandidateDept(dept?: string): string {
  return normalizeDeptSegments(dept).join(" / ");
}

export function classifyOrgRelation(selfDept?: string, candidateDept?: string): OrgRelation | null {
  const selfSegments = normalizeDeptSegments(selfDept);
  const candSegments = normalizeDeptSegments(candidateDept);
  if (selfSegments.length === 0 || candSegments.length === 0) return null;
  const limit = Math.min(selfSegments.length, candSegments.length);
  let lcp = 0;
  while (lcp < limit && selfSegments[lcp].toLowerCase() === candSegments[lcp].toLowerCase()) {
    lcp += 1;
  }
  if (lcp === selfSegments.length && candSegments.length === selfSegments.length) {
    return { kind: "same", label: "本部门" };
  }
  if (lcp === selfSegments.length && candSegments.length > selfSegments.length) {
    return { kind: "child", label: "下级部门" };
  }
  if (lcp === candSegments.length && selfSegments.length - candSegments.length === 1) {
    return { kind: "parent", label: "上级部门" };
  }
  if (selfSegments.length >= 2 && lcp === selfSegments.length - 1 && candSegments.length >= selfSegments.length) {
    return { kind: "sibling", label: "同级部门" };
  }
  return null;
}

const CONTACT_SOURCE_LABELS: Record<string, string> = {
  local: "本机联系人",
  coremail: "企业通讯录",
  history: "历史往来",
  knowledge: "知识库",
  recent: "最近往来",
};

function formatCandidateMeta(candidate: ContactCandidate): { display: string; full: string } {
  const fullDept = normalizeDeptSegments(candidate.dept).join("/");
  const formattedDept = formatCandidateDept(candidate.dept);
  const duty = candidate.duty?.trim() || "";
  const sourceLabel = candidate.source ? (CONTACT_SOURCE_LABELS[candidate.source] || candidate.source) : "";
  const full = [duty, fullDept].filter(Boolean).join(" · ") || sourceLabel;
  const display = [duty, formattedDept].filter(Boolean).join(" · ") || sourceLabel;
  return { display, full };
}

/** Deterministic palette tokens: every entry is contrast-tested in design-token-contrast.test.ts. */
const AVATAR_PALETTES = [
  { bg: "var(--avatar-blue-bg)", color: "var(--avatar-blue-fg)", border: "var(--avatar-blue-border)" },
  { bg: "var(--avatar-emerald-bg)", color: "var(--avatar-emerald-fg)", border: "var(--avatar-emerald-border)" },
  { bg: "var(--avatar-amber-bg)", color: "var(--avatar-amber-fg)", border: "var(--avatar-amber-border)" },
  { bg: "var(--avatar-violet-bg)", color: "var(--avatar-violet-fg)", border: "var(--avatar-violet-border)" },
  { bg: "var(--avatar-rose-bg)", color: "var(--avatar-rose-fg)", border: "var(--avatar-rose-border)" },
  { bg: "var(--avatar-sky-bg)", color: "var(--avatar-sky-fg)", border: "var(--avatar-sky-border)" },
  { bg: "var(--avatar-purple-bg)", color: "var(--avatar-purple-fg)", border: "var(--avatar-purple-border)" },
  { bg: "var(--avatar-indigo-bg)", color: "var(--avatar-indigo-fg)", border: "var(--avatar-indigo-border)" },
];

function stringHash(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function getRecipientAvatar(address: string, displayName?: string): { initial: string; palette: typeof AVATAR_PALETTES[0] } {
  const clean = address.replace(/^<+|>+$/g, "").trim();
  const hash = stringHash(clean);
  const palette = AVATAR_PALETTES[hash % AVATAR_PALETTES.length];
  const nameSource = displayName?.trim() || clean.split("@")[0] || clean;
  const initial = (nameSource.charAt(0) || "?").toUpperCase();
  return { initial, palette };
}

function highlightSubstring(text: string, query: string): React.ReactNode {
  if (!text || !query) return text;
  const trimmed = query.trim();
  if (!trimmed) return text;
  const idx = text.toLowerCase().indexOf(trimmed.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="recipient-picker__highlight">{text.slice(idx, idx + trimmed.length)}</mark>
      {text.slice(idx + trimmed.length)}
    </>
  );
}

function highlightMatch(text: string, query: string): React.ReactNode {
  if (!text || !query) return text;
  const trimmed = query.trim();
  if (!trimmed) return text;

  // 1. pinyin-pro (Chinese, Pinyin full, acronym initials, rare characters & polyphones)
  const matchIndices = matchPinyin(text, trimmed);
  if (Array.isArray(matchIndices) && matchIndices.length > 0) {
    const indexSet = new Set(matchIndices);
    const segments: React.ReactNode[] = [];
    let idx = 0;
    while (idx < text.length) {
      const highlighted = indexSet.has(idx);
      let next = idx + 1;
      while (next < text.length && indexSet.has(next) === highlighted) {
        next += 1;
      }
      const slice = text.slice(idx, next);
      segments.push(
        highlighted
          ? <mark className="recipient-picker__highlight" key={`${idx}-${next}`}>{slice}</mark>
          : slice,
      );
      idx = next;
    }
    return <>{segments}</>;
  }

  // 2. Case-insensitive substring match (email, latin names, digits)
  return highlightSubstring(text, trimmed);
}

export function RecipientPicker({
  field,
  label,
  values,
  existingRecipients,
  contactLabels,
  protectedRecipients,
  disabled = false,
  api,
  onChange,
  onSelectCandidate,
  onError,
  onDraftChange,
  resetKey,
  placeholder,
  renderActions,
}: RecipientPickerProps) {
  const inputId = useId();
  const listboxId = `${inputId}-contacts`;
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState<{
    query: string;
    contextKey: string;
    candidates?: ContactCandidate[];
  } | null>(null);
  const [selfDept, setSelfDept] = useState("");
  const [frequentEmails, setFrequentEmails] = useState<string[]>([]);
  const [boundEmails, setBoundEmails] = useState<string[]>([]);
  const [cooccurringEmails, setCooccurringEmails] = useState<string[]>([]);
  const [zeroQueryOpen, setZeroQueryOpen] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [pickedContacts, setPickedContacts] = useState<Record<string, ContactCandidate>>({});
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const userNavigatedRef = useRef(false);
  const suppressNextFocusRef = useRef(false);
  const setInputDraft = (value: string) => {
    setDraft(value);
    onDraftChange?.(value);
  };

  useEffect(() => {
    setDraft("");
    setSearch(null);
    setSelfDept("");
    setFrequentEmails([]);
    setBoundEmails([]);
    setCooccurringEmails([]);
    setZeroQueryOpen(false);
    setIsComposing(false);
    setActiveIndex(-1);
    userNavigatedRef.current = false;
  }, [resetKey]);

  const frequentEmailSet = useMemo(
    () => new Set(frequentEmails.map((email) => normalizeRecipient(email) || email.trim().toLowerCase()).filter(Boolean)),
    [frequentEmails],
  );
  const boundEmailSet = useMemo(
    () => new Set(boundEmails.map((email) => normalizeRecipient(email) || email.trim().toLowerCase()).filter(Boolean)),
    [boundEmails],
  );
  const cooccurringEmailSet = useMemo(
    () => new Set(cooccurringEmails.map((email) => normalizeRecipient(email) || email.trim().toLowerCase()).filter(Boolean)),
    [cooccurringEmails],
  );

  const normalizedValues = useMemo(
    () => new Set(values.map((value) => normalizeRecipient(value) || value.trim().toLowerCase())),
    [values],
  );
  const normalizedValuesRef = useRef(normalizedValues);
  normalizedValuesRef.current = normalizedValues;

  const contextEmails = useMemo(() => {
    const unique: string[] = [];
    const seen = new Set<string>();
    const addList = (list?: string[]) => {
      for (const raw of list || []) {
        const addr = normalizeRecipient(raw);
        if (!addr || seen.has(addr)) continue;
        seen.add(addr);
        unique.push(addr);
        if (unique.length >= 20) return;
      }
    };
    addList(existingRecipients?.to);
    addList(existingRecipients?.cc);
    addList(existingRecipients?.bcc);
    addList(values);
    return unique.slice(0, 20);
  }, [existingRecipients, values]);
  const contextKey = contextEmails.join(",");
  const trimmedDraft = draft.trim();
  const isZeroQuery = !trimmedDraft && zeroQueryOpen;
  const currentSearch = !disabled && (trimmedDraft || isZeroQuery)
    && search?.query === trimmedDraft && search.contextKey === contextKey
    ? search
    : null;
  const candidates = currentSearch?.candidates ?? [];
  const searchState = currentSearch ? (currentSearch.candidates ? "ready" : "loading") : "idle";

  const otherFieldByEmail = useMemo(() => {
    const map = new Map<string, RecipientField>();
    if (!existingRecipients) return map;
    for (const targetField of ["to", "cc", "bcc"] as RecipientField[]) {
      if (targetField === field) continue;
      for (const raw of existingRecipients[targetField] || []) {
        const addr = normalizeRecipient(raw) || raw.trim().toLowerCase();
        if (addr && !map.has(addr)) map.set(addr, targetField);
      }
    }
    return map;
  }, [existingRecipients, field]);

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const address of values) {
      const normalized = normalizeRecipient(address) || address.trim().toLowerCase();
      const info = contactLabels?.[normalized] ?? pickedContacts[normalized];
      const displayName = info?.name?.trim();
      if (!displayName) continue;
      counts.set(displayName, (counts.get(displayName) || 0) + 1);
    }
    return new Set(Array.from(counts.entries()).filter(([, count]) => count > 1).map(([name]) => name));
  }, [contactLabels, pickedContacts, values]);

  useEffect(() => {
    setSearch(null);
    if (disabled || (!trimmedDraft && !isZeroQuery)) {
      setSelfDept("");
      setFrequentEmails([]);
      setBoundEmails([]);
      setCooccurringEmails([]);
      setActiveIndex(-1);
      userNavigatedRef.current = false;
      return undefined;
    }
    const contextList = contextKey ? contextKey.split(",") : [];
    const requestLimit = isZeroQuery ? 8 : 12;
    const debounceMs = isZeroQuery ? 100 : 180;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearch({ query: trimmedDraft, contextKey });
      const request = contextList.length > 0
        ? api.contacts(trimmedDraft, requestLimit, controller.signal, contextList)
        : api.contacts(trimmedDraft, requestLimit, controller.signal);
      request
        .then((result) => {
          if (controller.signal.aborted) return;
          const nextCandidates = Array.isArray(result?.candidates) ? result.candidates : [];
          setSearch({ query: trimmedDraft, contextKey, candidates: nextCandidates });
          setSelfDept(typeof result?.self_dept === "string" ? result.self_dept : "");
          setFrequentEmails(Array.isArray(result?.frequent_emails) ? result.frequent_emails : []);
          setBoundEmails(Array.isArray(result?.bound_emails) ? result.bound_emails : []);
          setCooccurringEmails(Array.isArray(result?.cooccurring_emails) ? result.cooccurring_emails : []);
          userNavigatedRef.current = false;
          if (nextCandidates.length === 0 || isZeroQuery) {
            setActiveIndex(-1);
          } else {
            const firstUnadded = nextCandidates.findIndex((item) => {
              const addr = normalizeRecipient(item.email) || item.email.trim().toLowerCase();
              return addr ? !normalizedValuesRef.current.has(addr) : true;
            });
            setActiveIndex(firstUnadded >= 0 ? firstUnadded : 0);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearch(null);
            setSelfDept("");
            setFrequentEmails([]);
            setBoundEmails([]);
            setCooccurringEmails([]);
            setActiveIndex(-1);
            userNavigatedRef.current = false;
          }
        });
    }, debounceMs);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [api, disabled, trimmedDraft, isZeroQuery, contextKey]);

  const addValues = (rawValues: string[]): string[] => {
    const invalid: string[] = [];
    const additions: string[] = [];
    const seen = new Set(normalizedValues);
    for (const raw of rawValues) {
      const address = normalizeRecipient(raw);
      if (!address) {
        invalid.push(raw);
        continue;
      }
      if (!seen.has(address)) {
        seen.add(address);
        additions.push(address);
      }
    }
    onError?.(invalid.length ? `地址格式不正确：${invalid.join("、")}` : null);
    if (additions.length) onChange([...values, ...additions]);
    return invalid;
  };

  const commitDraft = (value = draft) => {
    const parts = splitDraft(value);
    if (!parts.length) return;
    const invalid = addValues(parts);
    setInputDraft(invalid.join("，"));
    setZeroQueryOpen(false);
    setSearch(null);
    setFrequentEmails([]);
    setBoundEmails([]);
    setCooccurringEmails([]);
    setActiveIndex(-1);
    userNavigatedRef.current = false;
  };

  const handleBlur = () => {
    setIsComposing(false);
    const parts = splitDraft(draft);
    if (parts.length > 0 && parts.every((part) => normalizeRecipient(part) !== null)) {
      commitDraft(draft);
      return;
    }
    setZeroQueryOpen(false);
    setSearch(null);
    setFrequentEmails([]);
    setBoundEmails([]);
    setCooccurringEmails([]);
    setActiveIndex(-1);
    userNavigatedRef.current = false;
  };

  const chooseCandidate = (candidate: ContactCandidate) => {
    const address = normalizeRecipient(candidate.email);
    if (!address) return;
    const merged = { ...candidate, email: address };
    setPickedContacts((current) => ({ ...current, [address]: merged }));
    onSelectCandidate?.(merged);
    if (!normalizedValues.has(address)) onChange([...values, address]);
    onError?.(null);
    setInputDraft("");
    setZeroQueryOpen(false);
    setIsComposing(false);
    setSearch(null);
    setFrequentEmails([]);
    setBoundEmails([]);
    setCooccurringEmails([]);
    setActiveIndex(-1);
    userNavigatedRef.current = false;
    if (document.activeElement !== inputRef.current) {
      suppressNextFocusRef.current = true;
      inputRef.current?.focus();
      suppressNextFocusRef.current = false;
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const currentDraft = event.currentTarget.value;
    if (event.key === "ArrowDown" && !candidates.length && !currentDraft.trim() && !disabled) {
      event.preventDefault();
      setZeroQueryOpen(true);
      return;
    }
    if (event.key === "ArrowDown" && candidates.length) {
      event.preventDefault();
      userNavigatedRef.current = true;
      setActiveIndex((current) => {
        const next = current < 0 ? 0 : (current + 1) % candidates.length;
        optionRefs.current[next]?.scrollIntoView?.({ block: "nearest" });
        return next;
      });
      return;
    }
    if (event.key === "ArrowUp" && candidates.length) {
      event.preventDefault();
      userNavigatedRef.current = true;
      setActiveIndex((current) => {
        const next = current <= 0 ? candidates.length - 1 : current - 1;
        optionRefs.current[next]?.scrollIntoView?.({ block: "nearest" });
        return next;
      });
      return;
    }
    if (event.key === "Escape") {
      if (candidates.length > 0 || zeroQueryOpen || searchState === "loading") {
        event.preventDefault();
        event.stopPropagation();
      }
      setZeroQueryOpen(false);
      setSearch(null);
      setFrequentEmails([]);
      setBoundEmails([]);
      setCooccurringEmails([]);
      setActiveIndex(-1);
      userNavigatedRef.current = false;
      return;
    }
    if ((event.key === "Enter" || event.key === "Tab") && activeIndex >= 0 && candidates[activeIndex]) {
      const selected = candidates[activeIndex];
      const typedEmail = normalizeRecipient(currentDraft);
      const selectedEmail = normalizeRecipient(selected.email);
      if (!typedEmail || typedEmail === selectedEmail || userNavigatedRef.current) {
        event.preventDefault();
        chooseCandidate(selected);
        return;
      }
    }
    if (event.key === "Enter" || event.key === "," || event.key === "，" || event.key === ";" || event.key === "；") {
      if (currentDraft.trim()) {
        event.preventDefault();
        commitDraft(currentDraft);
      }
    }
    if (event.key === "Backspace" && !currentDraft && values.length) {
      onChange(values.slice(0, -1));
    }
  };

  const isDraftValidEmail = Boolean(normalizeRecipient(draft));
  const showSuggestions = candidates.length > 0
    || (trimmedDraft.length > 0 && (searchState === "loading" || (searchState === "ready" && !isDraftValidEmail)));
  const hintText = candidates.length > 0
    ? "↑↓ 切换 · 回车选择 · Esc 关闭"
    : (isDraftValidEmail ? "按回车添加收件人" : "输入姓名、拼音、部门或完整邮箱，回车确认");

  return (
    <div className="recipient-picker" data-testid={`recipient-picker-${field}`}>
      <div
        className="compose-recipient-field"
        role="group"
        aria-label={label}
        onClick={() => inputRef.current?.focus()}
      >
        {values.map((address) => {
          const normalizedAddr = normalizeRecipient(address) || address.trim().toLowerCase();
          const contactInfo = contactLabels?.[normalizedAddr] ?? pickedContacts[normalizedAddr];
          const contactName = contactInfo?.name?.trim() || "";
          const { initial, palette } = getRecipientAvatar(address, contactName);
          const leafDept = contactInfo?.dept ? normalizeDeptSegments(contactInfo.dept).at(-1) : "";
          const disambiguation = contactName && duplicateNames.has(contactName)
            ? (leafDept || address.split("@")[0])
            : "";
          const chipLabel = contactName
            ? (disambiguation ? `${contactName}（${disambiguation}）` : contactName)
            : address;
          const isProtected = Boolean(protectedRecipients?.has(normalizedAddr));
          const baseTitle = contactName
            ? [
              `${contactName} <${address}>`,
              contactInfo?.duty?.trim() || "",
              normalizeDeptSegments(contactInfo?.dept).join("/"),
            ].filter(Boolean).join(" · ")
            : address;
          const chipTitle = isProtected
            ? `${baseTitle} · 受保护收件人（发送前需二次确认）`
            : baseTitle;
          return (
            <span
              className={`compose-recipient-chip${isProtected ? " compose-recipient-chip--protected" : ""}`}
              data-testid="recipient-chip"
              data-email={address}
              data-protected={isProtected ? "true" : undefined}
              title={chipTitle}
              key={`${field}-${address}`}
            >
              {isProtected ? (
                <UiIcon name="shield-alert" size={12} className="compose-recipient-chip__shield" />
              ) : (
                <span
                  className="compose-recipient-chip__avatar"
                  data-initial={initial}
                  style={{ backgroundColor: palette.bg, color: palette.color, borderColor: palette.border }}
                  aria-hidden="true"
                />
              )}
              {chipLabel}
              <button
                className="compose-recipient-chip__remove"
                type="button"
                aria-label={contactName ? `移除${contactName} (${address})` : `移除${address}`}
                title={contactName ? `移除${contactName}` : `移除${address}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onChange(values.filter((item) => item !== address));
                }}
                disabled={disabled}
              >
                ×
              </button>
            </span>
          );
        })}
        <input
          ref={inputRef}
          id={inputId}
          className="compose-recipient-field__input"
          role="combobox"
          aria-label={label}
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-expanded={showSuggestions}
          aria-activedescendant={activeIndex >= 0 && candidates[activeIndex] ? `${listboxId}-${activeIndex}` : undefined}
          value={draft}
          onInput={(event) => {
            const value = event.currentTarget.value;
            if (!RECIPIENT_SPLIT_PATTERN.test(value)) {
              setInputDraft(value);
              onError?.(null);
              return;
            }
            const parts = value.split(/[,;，；\n]/u);
            const invalid = addValues(parts.slice(0, -1));
            setInputDraft([...invalid, parts.at(-1) || ""].filter(Boolean).join("，"));
          }}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => setIsComposing(true)}
          onCompositionEnd={() => setIsComposing(false)}
          onFocus={(event) => {
            if (event.currentTarget.dataset.skipAutoZeroQuery === "1") {
              delete event.currentTarget.dataset.skipAutoZeroQuery;
              return;
            }
            if (!disabled && !suppressNextFocusRef.current && !draft.trim()) {
              setZeroQueryOpen(true);
            }
          }}
          onClick={() => {
            if (!disabled && !draft.trim()) {
              setZeroQueryOpen(true);
            }
          }}
          onBlur={handleBlur}
          placeholder={placeholder || (values.length === 0 ? "输入姓名、拼音、部门或邮箱" : "继续添加")}
          disabled={disabled}
        />
        {renderActions && <div className="recipient-picker__actions">{renderActions}</div>}
      </div>
      {trimmedDraft && <span className="recipient-picker__hint">{hintText}</span>}
      {showSuggestions && (
        <div
          className={[
            "recipient-picker__suggestions",
            isComposing ? "recipient-picker__suggestions--ime-offset" : "",
          ].filter(Boolean).join(" ")}
          id={listboxId}
          role="listbox"
          aria-label={`${label}联系人建议`}
        >
          {!trimmedDraft && candidates.length > 0 && (
            <div className="recipient-picker__section-header" role="presentation">
              {cooccurringEmails.length > 0 ? "常同组协作与常用联系人" : "最近常用联系人"}
            </div>
          )}
          {candidates.length === 0 ? (
            <div className="recipient-picker__status" role="status">
              {searchState === "loading"
                ? "正在检索通讯录…"
                : "未找到匹配联系人，可直接输入完整邮箱后按回车添加"}
            </div>
          ) : candidates.map((candidate, index) => {
            const meta = formatCandidateMeta(candidate);
            const showMeta = Boolean(candidate.duty?.trim() || normalizeDeptSegments(candidate.dept).length || candidate.source);
            const normalizedCandidateEmail = normalizeRecipient(candidate.email) || candidate.email.trim().toLowerCase();
            const isInCurrentField = normalizedValues.has(normalizedCandidateEmail);
            const otherField = !isInCurrentField ? otherFieldByEmail.get(normalizedCandidateEmail) : undefined;
            const addedLabel = isInCurrentField ? "已添加" : (otherField ? `已在${FIELD_LABELS[otherField]}` : null);
            const relation = classifyOrgRelation(selfDept, candidate.dept);
            const isBound = boundEmailSet.has(normalizedCandidateEmail);
            const isCooccurring = cooccurringEmailSet.has(normalizedCandidateEmail);
            const isFrequent = frequentEmailSet.has(normalizedCandidateEmail);
            const selectionBadge = isBound
              ? { kind: "bound", label: "已绑定" }
              : (isCooccurring
                ? { kind: "cooccurring", label: "常同组" }
                : (isFrequent ? { kind: "frequent", label: "常用" } : null));
            return (
              <button
                ref={(element) => { optionRefs.current[index] = element; }}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                id={`${listboxId}-${index}`}
                className={[
                  "recipient-picker__option",
                  index === activeIndex ? "recipient-picker__option--active" : "",
                  isInCurrentField ? "recipient-picker__option--added" : "",
                ].filter(Boolean).join(" ")}
                data-testid="contact-option"
                key={`${candidate.email}-${index}`}
                onMouseEnter={() => {
                  userNavigatedRef.current = true;
                  setActiveIndex(index);
                }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => chooseCandidate(candidate)}
              >
                <span className="recipient-picker__option-top">
                  <span className="recipient-picker__option-identity">
                    <strong>{highlightMatch(candidateLabel(candidate), draft)}</strong>
                    {selectionBadge && (
                      <span className={`recipient-picker__badge recipient-picker__badge--${selectionBadge.kind}`}>
                        {selectionBadge.label}
                      </span>
                    )}
                    {relation && (
                      <span className={`recipient-picker__badge recipient-picker__badge--${relation.kind}`}>
                        {relation.label}
                      </span>
                    )}
                    {addedLabel && (
                      <span className="recipient-picker__badge recipient-picker__badge--added">
                        {addedLabel}
                      </span>
                    )}
                  </span>
                  <span className="recipient-picker__option-email">{highlightMatch(candidate.email, draft)}</span>
                </span>
                {showMeta && (
                  <small className="recipient-picker__option-org" title={meta.full}>
                    {highlightSubstring(meta.display, draft)}
                  </small>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
