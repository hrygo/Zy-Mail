import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Mail, MailSearchRecord } from "../types";
import type { AppearanceMode } from "../utils/appearance";
import type { SettingsSection } from "./SettingsPanel";
import { describeMailSearchRecord } from "../search-state";
import { UiIcon, type UiIconName } from "./ui/SvgIcon";
import { restoreFocusSafely } from "../utils/focusTrap";
import "../styles/command-palette.css";

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  recentQueries: readonly MailSearchRecord[];
  appearanceMode: AppearanceMode;
  onSubmitSearch: (query: string, record?: MailSearchRecord) => void;
  searchEmails?: (query: string, signal: AbortSignal) => Promise<Mail[]>;
  onSelectEmail?: (emailId: number) => void;
  onNewCompose: () => void;
  onQuickReplyCurrent?: () => void;
  onOpenPlanToday: () => void;
  onOpenDailyReport: () => void;
  onSyncInbox: () => void;
  onSyncOutbound: () => void;
  onOpenSettings: (
    section?: SettingsSection,
    options?: { rulesTab?: "priority" | "protected"; accountFocus?: "activity" },
  ) => void;
  onToggleSidebar: () => void;
  onOpenHotkeys: () => void;
  onOpenOnboarding?: () => void;
  onNavigateView: (target:
    | "today"
    | "inbox"
    | "outbound"
    | "drafts"
    | "actions"
    | "knowledge"
    | "spam") => void;
  onChangeAppearance: (mode: AppearanceMode) => void;
}

type PaletteGroup = "搜索" | "匹配邮件" | "快捷操作" | "前往视图" | "外观模式" | "最近搜索";

interface PaletteItem {
  id: string;
  group: PaletteGroup;
  label: string;
  meta?: string;
  keywords: string;
  icon: UiIconName;
  shortcut?: string;
  badge?: string;
  run: () => void;
}

function matchesQuery(item: PaletteItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const haystack = `${item.label} ${item.group} ${item.keywords}`.toLocaleLowerCase();
  const terms = normalizedQuery.split(/\s+/).filter(Boolean);
  return terms.every((term) => haystack.includes(term));
}

export function CommandPalette({
  open,
  onClose,
  recentQueries,
  appearanceMode,
  onSubmitSearch,
  searchEmails,
  onSelectEmail,
  onNewCompose,
  onQuickReplyCurrent,
  onOpenPlanToday,
  onOpenDailyReport,
  onSyncInbox,
  onSyncOutbound,
  onOpenSettings,
  onToggleSidebar,
  onOpenHotkeys,
  onOpenOnboarding,
  onNavigateView,
  onChangeAppearance,
}: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const invokerRef = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [matchedEmails, setMatchedEmails] = useState<Mail[]>([]);
  const [matchingLoading, setMatchingLoading] = useState(false);
  const listId = `command-palette-list-${useId().replace(/:/g, "")}`;
  const titleId = `command-palette-title-${useId().replace(/:/g, "")}`;

  const supportsShowModal = typeof HTMLDialogElement !== "undefined"
    && typeof HTMLDialogElement.prototype.showModal === "function";

  const staticItems = useMemo<PaletteItem[]>(() => [
    {
      id: "action-compose",
      group: "快捷操作",
      label: "新建邮件",
      keywords: "compose new mail write 写邮件",
      icon: "pen",
      shortcut: "⌘N",
      run: onNewCompose,
    },
    ...(onQuickReplyCurrent
      ? [{
          id: "action-quick-reply",
          group: "快捷操作" as const,
          label: "快速回复当前邮件",
          keywords: "reply quick mail 回复 快速回复",
          icon: "mail" as const,
          shortcut: "R",
          run: onQuickReplyCurrent,
        }]
      : []),
    {
      id: "action-plan-today",
      group: "快捷操作",
      label: "规划今天",
      keywords: "plan today focus drawer 聚焦 安排 计划",
      icon: "calendar",
      run: onOpenPlanToday,
    },
    {
      id: "action-daily-report",
      group: "快捷操作",
      label: "查看今日晨报",
      keywords: "briefing morning report daily 晨报 日报",
      icon: "sparkles",
      run: onOpenDailyReport,
    },
    {
      id: "action-sync-inbox",
      group: "快捷操作",
      label: "立即同步收件箱",
      keywords: "sync fetch refresh inbox 同步 刷新 收件",
      icon: "zap",
      shortcut: "⌘R",
      run: onSyncInbox,
    },
    {
      id: "action-sync-outbound",
      group: "快捷操作",
      label: "同步发件箱",
      keywords: "sync fetchsent outbound sent 同步 发件",
      icon: "send",
      shortcut: "⇧⌘R",
      run: onSyncOutbound,
    },
    {
      id: "action-settings",
      group: "快捷操作",
      label: "打开偏好设置",
      keywords: "settings preferences config general 设置 偏好 选项 通用 桌面",
      icon: "target",
      shortcut: "⌘,",
      run: () => onOpenSettings("general"),
    },
    {
      id: "settings-notifications",
      group: "快捷操作",
      label: "偏好设置：通知与免打扰",
      keywords: "settings notifications dnd badge privacy 通知 免打扰 徽标 隐私",
      icon: "clock",
      run: () => onOpenSettings("notifications"),
    },
    {
      id: "settings-account",
      group: "快捷操作",
      label: "偏好设置：账户与同步",
      keywords: "settings status sync health jobs account 日志 状态 同步 账户",
      icon: "bar-chart",
      run: () => onOpenSettings("account"),
    },
    {
      id: "settings-rules",
      group: "快捷操作",
      label: "偏好设置：优先级规则",
      keywords: "settings priority rules 优先级 规则",
      icon: "ruler",
      run: () => onOpenSettings("rules", { rulesTab: "priority" }),
    },
    {
      id: "settings-protected",
      group: "快捷操作",
      label: "偏好设置：收件人保护",
      keywords: "settings protected recipients guard 收件人 保护",
      icon: "shield-check",
      run: () => onOpenSettings("rules", { rulesTab: "protected" }),
    },
    {
      id: "settings-integration",
      group: "快捷操作",
      label: "偏好设置：AI 与宿主集成",
      keywords: "settings ai dsh cli skill diagnostics 集成 诊断",
      icon: "sparkles",
      run: () => onOpenSettings("integration"),
    },
    {
      id: "action-toggle-sidebar",
      group: "快捷操作",
      label: "切换侧边栏",
      keywords: "sidebar collapse expand 折叠 展开 侧栏",
      icon: "more-horizontal",
      shortcut: "⌘\\",
      run: onToggleSidebar,
    },
    {
      id: "action-hotkeys",
      group: "快捷操作",
      label: "查看快捷键说明",
      keywords: "hotkeys shortcuts keyboard help 快捷键 帮助",
      icon: "lightbulb",
      shortcut: "?",
      run: onOpenHotkeys,
    },
    ...(onOpenOnboarding
      ? [{
          id: "action-onboarding",
          group: "快捷操作" as const,
          label: "打开上手指南",
          keywords: "onboarding guide tutorial help 指南 新手 引导",
          icon: "sparkles" as const,
          run: onOpenOnboarding,
        }]
      : []),
    {
      id: "view-today",
      group: "前往视图",
      label: "今日",
      keywords: "today focus 今日 工作台",
      icon: "calendar",
      shortcut: "⌘1",
      run: () => onNavigateView("today"),
    },
    {
      id: "view-inbox",
      group: "前往视图",
      label: "收件箱",
      keywords: "inbox mail 收件 邮件",
      icon: "inbox",
      shortcut: "⌘2",
      run: () => onNavigateView("inbox"),
    },
    {
      id: "view-outbound",
      group: "前往视图",
      label: "发件箱",
      keywords: "sent outbound 已发送 发件",
      icon: "send",
      shortcut: "⌘3",
      run: () => onNavigateView("outbound"),
    },
    {
      id: "view-drafts",
      group: "前往视图",
      label: "草稿箱",
      keywords: "drafts approval 草稿 审批",
      icon: "file-text",
      shortcut: "⌘4",
      run: () => onNavigateView("drafts"),
    },
    {
      id: "view-actions",
      group: "前往视图",
      label: "行动项",
      keywords: "actions todo tasks 待办 任务",
      icon: "check-square",
      shortcut: "⌘5",
      run: () => onNavigateView("actions"),
    },
    {
      id: "view-knowledge",
      group: "前往视图",
      label: "知识",
      keywords: "knowledge notes wiki 知识 笔记",
      icon: "folder",
      shortcut: "⌘6",
      run: () => onNavigateView("knowledge"),
    },
    {
      id: "view-spam",
      group: "前往视图",
      label: "垃圾邮件",
      keywords: "spam junk quarantine 垃圾 隔离",
      icon: "shield-alert",
      shortcut: "⌘7",
      run: () => onNavigateView("spam"),
    },
    {
      id: "appearance-system",
      group: "外观模式",
      label: "外观：跟随系统",
      keywords: "theme appearance system auto 主题 外观 系统",
      icon: "sparkles",
      badge: appearanceMode === "system" ? "当前" : undefined,
      run: () => onChangeAppearance("system"),
    },
    {
      id: "appearance-light",
      group: "外观模式",
      label: "外观：浅色模式",
      keywords: "theme appearance light 主题 外观 浅色 亮色",
      icon: "sun",
      badge: appearanceMode === "light" ? "当前" : undefined,
      run: () => onChangeAppearance("light"),
    },
    {
      id: "appearance-dark",
      group: "外观模式",
      label: "外观：深色模式",
      keywords: "theme appearance dark night 主题 外观 深色 暗色",
      icon: "moon",
      badge: appearanceMode === "dark" ? "当前" : undefined,
      run: () => onChangeAppearance("dark"),
    },
  ], [
    appearanceMode,
    onChangeAppearance,
    onNavigateView,
    onNewCompose,
    onQuickReplyCurrent,
    onOpenDailyReport,
    onOpenHotkeys,
    onOpenOnboarding,
    onOpenPlanToday,
    onOpenSettings,
    onSyncInbox,
    onSyncOutbound,
    onToggleSidebar,
  ]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!open || !searchEmails || trimmed.length < 2) {
      setMatchedEmails([]);
      setMatchingLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    setMatchingLoading(true);
    const timer = window.setTimeout(() => {
      searchEmails(trimmed, controller.signal)
        .then((results) => {
          if (controller.signal.aborted) return;
          setMatchedEmails(Array.isArray(results) ? results.slice(0, 5) : []);
          setMatchingLoading(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setMatchedEmails([]);
          setMatchingLoading(false);
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, searchEmails]);

  const items = useMemo<PaletteItem[]>(() => {
    const trimmed = query.trim();
    const normalized = trimmed.toLocaleLowerCase();
    const result: PaletteItem[] = [];

    if (trimmed) {
      result.push({
        id: `search-mail-${trimmed}`,
        group: "搜索",
        label: `搜索邮件「${trimmed}」`,
        keywords: trimmed,
        icon: "search",
        shortcut: "↵",
        run: () => onSubmitSearch(trimmed),
      });
    }

    if (trimmed.length >= 2 && matchedEmails.length > 0 && onSelectEmail) {
      for (const mail of matchedEmails) {
        const sender = mail.from_name?.trim() || mail.from_addr?.trim() || "未知发件人";
        const dateLabel = mail.date ? mail.date.slice(0, 10) : "";
        result.push({
          id: `email-${mail.id}`,
          group: "匹配邮件",
          label: mail.subject || "（无主题）",
          meta: dateLabel ? `${sender} · ${dateLabel}` : sender,
          keywords: `${mail.subject || ""} ${sender}`,
          icon: mail.direction === "outbound" ? "send" : "mail",
          run: () => onSelectEmail(mail.id),
        });
      }
    }

    for (const item of staticItems) {
      if (matchesQuery(item, normalized)) result.push(item);
    }

    const recentMatches = recentQueries
      .map((record) => {
        const desc = describeMailSearchRecord(record);
        return { record, desc };
      })
      .filter(({ desc }) => !normalized || desc.toLocaleLowerCase().includes(normalized))
      .slice(0, 4);

    for (const { record, desc } of recentMatches) {
      result.push({
        id: `recent-${record.id}`,
        group: "最近搜索",
        label: desc,
        keywords: desc,
        icon: "clock",
        run: () => onSubmitSearch(record.query, record),
      });
    }

    return result;
  }, [matchedEmails, onSelectEmail, onSubmitSearch, query, recentQueries, staticItems]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;

    if (open) {
      invokerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setActiveIndex(0);
      if (supportsShowModal) {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
      const raf = window.requestAnimationFrame(() => inputRef.current?.focus());
      return () => window.cancelAnimationFrame(raf);
    }

    if (dialog.open) {
      if (supportsShowModal && typeof dialog.close === "function") {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
    }
    const previous = invokerRef.current;
    invokerRef.current = null;
    if (previous) restoreFocusSafely(previous);
    return undefined;
  }, [open, supportsShowModal]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return undefined;
    if (typeof HTMLDialogElement !== "undefined" && "closedBy" in HTMLDialogElement.prototype) {
      return undefined;
    }

    const isOutside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left
        || event.clientX > rect.right
        || event.clientY < rect.top
        || event.clientY > rect.bottom
      );
    };

    let pressedOutside = false;
    const handlePointerDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const handlePointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event)) {
        onClose();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("pointerdown", handlePointerDown);
    dialog.addEventListener("pointerup", handlePointerUp);
    return () => {
      dialog.removeEventListener("pointerdown", handlePointerDown);
      dialog.removeEventListener("pointerup", handlePointerUp);
    };
  }, [onClose, open]);

  useEffect(() => {
    if (!open) return;
    const activeEl = dialogRef.current?.querySelector<HTMLElement>(`#${listId}-opt-${activeIndex}`);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, listId, open]);

  const executeItem = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (items.length > 0) setActiveIndex((idx) => (idx + 1) % items.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length > 0) setActiveIndex((idx) => (idx <= 0 ? items.length - 1 : idx - 1));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      executeItem(items[activeIndex]);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (query.trim().length > 0) {
        setQuery("");
      } else {
        onClose();
      }
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const groupedItems = useMemo(() => {
    const groups: Array<{ group: PaletteGroup; entries: Array<{ item: PaletteItem; index: number }> }> = [];
    items.forEach((item, index) => {
      const existing = groups.find((entry) => entry.group === item.group);
      if (existing) existing.entries.push({ item, index });
      else groups.push({ group: item.group, entries: [{ item, index }] });
    });
    return groups;
  }, [items]);

  const dialogFallbackAttrs = supportsShowModal
    ? {}
    : { role: "dialog" as const, "aria-modal": true };

  return (
    <dialog
      ref={dialogRef}
      className="command-palette"
      data-testid="command-palette"
      aria-labelledby={titleId}
      {...dialogFallbackAttrs}
      {...({ closedby: "any" } as Record<string, string>)}
      onKeyDown={handleKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        if (query.trim().length > 0) {
          setQuery("");
        } else {
          onClose();
        }
      }}
      onClose={() => {
        if (open) onClose();
      }}
    >
      <div className="command-palette__surface">
        <h2 id={titleId} className="sr-only">全局命令面板</h2>
        <div className="command-palette__search-row">
          <UiIcon name="search" size={16} className="command-palette__search-icon" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            className="command-palette__input"
            data-testid="command-palette-input"
            placeholder="输入命令、视图名，或关键词搜索邮件…"
            aria-label="命令或邮件搜索"
            aria-autocomplete="list"
            aria-expanded={open && items.length > 0}
            aria-controls={listId}
            aria-activedescendant={items[activeIndex] ? `${listId}-opt-${activeIndex}` : undefined}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && (
            <button
              type="button"
              className="command-palette__clear"
              aria-label="清空输入"
              title="清空输入"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              清空
            </button>
          )}
          <kbd className="command-palette__kbd">Esc</kbd>
        </div>

        <div className="command-palette__list" id={listId} role="listbox" aria-label="可用命令">
          {matchingLoading && (
            <div className="command-palette__matching-status" role="status" aria-live="polite">
              正在匹配邮件…
            </div>
          )}
          {groupedItems.length === 0 ? (
            <div className="command-palette__empty">未找到匹配命令</div>
          ) : (
            groupedItems.map(({ group, entries }) => (
              <div className="command-palette__group" key={group} role="group" aria-label={group}>
                <div className="command-palette__group-label">{group}</div>
                {entries.map(({ item, index }) => {
                  const selected = index === activeIndex;
                  return (
                    <button
                      key={item.id}
                      id={`${listId}-opt-${index}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-command-id={item.id}
                      className={`command-palette__item${selected ? " command-palette__item--active" : ""}`}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => executeItem(item)}
                    >
                      <span className="command-palette__item-lead">
                        <UiIcon name={item.icon} size={14} className="command-palette__item-icon" />
                        <span className="command-palette__item-copy">
                          <span className="command-palette__item-label">{item.label}</span>
                          {item.meta && (
                            <span className="command-palette__item-meta">{item.meta}</span>
                          )}
                        </span>
                        {item.badge && (
                          <span className="command-palette__item-badge">{item.badge}</span>
                        )}
                      </span>
                      {item.shortcut && (
                        <kbd className="command-palette__item-kbd">{item.shortcut}</kbd>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="command-palette__footer" aria-hidden="true">
          <span>↑↓ 选择</span>
          <span>↵ 执行</span>
          <span>Esc 清空或关闭</span>
        </div>
      </div>
    </dialog>
  );
}
