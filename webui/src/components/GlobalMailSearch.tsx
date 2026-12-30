import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import type { MailSearchDirection, MailSearchKeywordMode, MailSearchRecord } from "../types";
import { describeMailSearchRecord } from "../search-state";

export type GlobalMailSearchProps = {
  value: string;
  scope?: MailSearchDirection;
  keywordMode?: MailSearchKeywordMode;
  committedValue?: string;
  committedScope?: MailSearchDirection;
  committedKeywordMode?: MailSearchKeywordMode;
  recentQueries: readonly MailSearchRecord[];
  inputRef?: React.RefObject<HTMLInputElement | null>;
  onChange: (value: string) => void;
  onKeywordModeChange?: (mode: MailSearchKeywordMode) => void;
  onScopeChange?: (scope: MailSearchDirection) => void;
  onSubmit: (value: string, scope: MailSearchDirection, record?: MailSearchRecord) => void;
  onCancelEdit?: () => void;
  onFocus?: () => void;
  onOpenCommandPalette?: () => void;
  scopeHint?: string;
  compact?: boolean;
};

export function GlobalMailSearch({
  value,
  scope = "all",
  keywordMode = "phrase",
  committedValue = "",
  committedScope = "all",
  committedKeywordMode = "phrase",
  recentQueries,
  inputRef,
  onChange,
  onKeywordModeChange,
  onScopeChange,
  onSubmit,
  onCancelEdit,
  onFocus,
  onOpenCommandPalette,
  scopeHint,
  compact = false,
}: GlobalMailSearchProps) {
  const [expanded, setExpanded] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const searchShellRef = useRef<HTMLFormElement | null>(null);
  const listId = `global-mail-search-list-${useId().replace(/:/g, "")}`;
  const suggestions = useMemo(() => {
    const query = value.trim().toLocaleLowerCase();
    return recentQueries
      .filter((item, index, items) => items.findIndex((candidate) => candidate.id === item.id) === index)
      .filter((item) => !query || describeMailSearchRecord(item).toLocaleLowerCase().includes(query))
      .slice(0, 6);
  }, [recentQueries, value]);

  const submit = (nextValue: string) => {
    onSubmit(nextValue.trim(), scope);
    setExpanded(false);
    setActiveIndex(-1);
    if (inputRef?.current) inputRef.current.scrollLeft = 0;
  };

  const submitSuggestion = (suggestion: MailSearchRecord) => {
    onChange(suggestion.query);
    onScopeChange?.(suggestion.filters.direction);
    onKeywordModeChange?.(suggestion.keywordMode);
    onSubmit(suggestion.query, suggestion.filters.direction, suggestion);
    setExpanded(false);
    setActiveIndex(-1);
  };

  const dirty = value.trim() !== committedValue.trim()
    || scope !== committedScope
    || keywordMode !== committedKeywordMode;

  useEffect(() => {
    if (!expanded) return undefined;
    const closeWhenOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !searchShellRef.current?.contains(target)) {
        setExpanded(false);
        setActiveIndex(-1);
      }
    };
    document.addEventListener("mousedown", closeWhenOutside);
    document.addEventListener("focusin", closeWhenOutside);
    return () => {
      document.removeEventListener("mousedown", closeWhenOutside);
      document.removeEventListener("focusin", closeWhenOutside);
    };
  }, [expanded]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" && suggestions.length > 0) {
      event.preventDefault();
      setExpanded(true);
      setActiveIndex((index) => (index + 1) % suggestions.length);
      return;
    }
    if (event.key === "ArrowUp" && suggestions.length > 0) {
      event.preventDefault();
      setExpanded(true);
      setActiveIndex((index) => (index <= 0 ? suggestions.length - 1 : index - 1));
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (dirty && onCancelEdit) {
        onCancelEdit();
      }
      setExpanded(false);
      setActiveIndex(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (activeIndex >= 0 && suggestions[activeIndex]) {
        submitSuggestion(suggestions[activeIndex]);
        return;
      }
      submit(value);
    }
  };

  const isExpandedState = expanded || dirty || value.length > 0 || scope !== "all";
  const isCompactIdle = compact && !isExpandedState;

  return (
    <form
      ref={searchShellRef}
      className={`global-mail-search${compact ? " global-mail-search--compact" : ""}${isCompactIdle ? " global-mail-search--compact-idle" : ""}${compact && isExpandedState ? " global-mail-search--expanded" : ""}`}
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        if (activeIndex >= 0 && suggestions[activeIndex]) {
          submitSuggestion(suggestions[activeIndex]);
          return;
        }
        submit(value);
      }}
    >
      <div className="global-mail-search__control">
        <div className="global-mail-search__scope-wrapper">
          <select
            className="global-mail-search__scope"
            aria-label="邮件范围"
            value={scope}
            onChange={(event) => onScopeChange?.(event.target.value as MailSearchDirection)}
          >
            <option value="all">全部</option>
            <option value="inbound">收件</option>
            <option value="outbound">发件</option>
          </select>
          <svg
            className="global-mail-search__scope-chevron"
            width="10"
            height="10"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m3 4.75 3 2.75 3-2.75" />
          </svg>
        </div>
        <span className="global-mail-search__divider" aria-hidden="true" />
        <div className="global-mail-search__mode-wrapper sr-only">
          <select
            className="global-mail-search__mode"
            aria-label="关键词匹配模式"
            value={keywordMode}
            onChange={(event) => onKeywordModeChange?.(event.target.value as MailSearchKeywordMode)}
          >
            <option value="phrase">连续匹配</option>
            <option value="all_words">全部词</option>
          </select>
        </div>
        <svg className="global-mail-search__icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.8-3.8" />
        </svg>
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          name="query"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            setExpanded(true);
            setActiveIndex(-1);
          }}
          onFocus={() => {
            setExpanded(true);
            onFocus?.();
          }}
          onBlur={() => {
            if (inputRef?.current) inputRef.current.scrollLeft = 0;
          }}
          onKeyDown={handleKeyDown}
          aria-label="全局邮件搜索"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={expanded && suggestions.length > 0}
          aria-controls={expanded && suggestions.length > 0 ? listId : undefined}
          aria-activedescendant={activeIndex >= 0 ? `${listId}-option-${activeIndex}` : undefined}
          placeholder={isCompactIdle ? "搜索邮件…" : "搜索主题、发件人、正文或附件…"}
          className="global-mail-search__input"
        />
        {value.length > 0 && (
          <button
            type="button"
            className="global-mail-search__clear"
            title="清空搜索词"
            aria-label="清空搜索词"
            onClick={() => {
              onChange("");
              setExpanded(false);
              inputRef?.current?.focus();
            }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        )}
        {dirty ? (
          <div className="global-mail-search__dirty-actions">
            {committedValue.trim().length > 0 && onCancelEdit && (
              <button
                type="button"
                className="global-mail-search__cancel"
                aria-label="取消编辑"
                title="恢复已应用的搜索词"
                onClick={onCancelEdit}
              >
                {value.length === 0 ? "还原" : "取消编辑"}
              </button>
            )}
            <button
              type="submit"
              className="global-mail-search__submit"
              title="按 Enter 搜索"
              aria-label="按 Enter 搜索"
            >
              <kbd className="global-mail-search__shortcut">↵ Enter</kbd>
              <span className="sr-only">按 Enter 搜索</span>
            </button>
          </div>
        ) : onOpenCommandPalette ? (
          <button
            type="button"
            className="global-mail-search__shortcut global-mail-search__cmdk-btn"
            aria-label="打开命令面板 (⌘K)"
            title="打开命令面板 (⌘K)"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onOpenCommandPalette();
            }}
          >
            ⌘K
          </button>
        ) : (
          <kbd className="global-mail-search__shortcut" aria-label="快捷键 Command K">⌘K</kbd>
        )}
      </div>
      {expanded && scopeHint && <div className="global-mail-search__scope-hint">{scopeHint}</div>}

      {expanded && suggestions.length > 0 && (
        <div className="global-mail-search__suggestions" id={listId} role="listbox" aria-label="最近搜索">
          <div className="global-mail-search__suggestions-label">最近搜索</div>
          {suggestions.map((suggestion, index) => (
            <button
              type="button"
              role="option"
              id={`${listId}-option-${index}`}
              aria-selected={index === activeIndex}
              className={index === activeIndex ? "global-mail-search__suggestion global-mail-search__suggestion--active" : "global-mail-search__suggestion"}
              key={suggestion.id}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => submitSuggestion(suggestion)}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                <path d="M12 8v5l3 2" />
                <circle cx="12" cy="12" r="9" />
              </svg>
              <span>{describeMailSearchRecord(suggestion)}</span>
            </button>
          ))}
        </div>
      )}
    </form>
  );
}
