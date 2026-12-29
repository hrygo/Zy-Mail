import React, { useEffect, useRef, useState } from "react";
import { ActionItem, Mail } from "../types";
import { formatThreadDate } from "../thread-view";
import { ConfirmModal } from "./ConfirmModal";
import { MailboxPagination } from "./MailboxPagination";
import { FilterPopover, PageHeaderPortal, SideDrawer, SubToolbar } from "./ui";
import { UiIcon } from "./ui/SvgIcon";

interface ActionItemsPanelProps {
  onSelectMailById?: (id: number) => void;
  onCompleted?: () => void;
  sourceEmailId?: number | null;
  onClearSource?: () => void;
}

type PreviewMail = Mail & {
  from_email?: string;
  text_body?: string;
  html_body?: string;
  body_text?: string;
  body_clean?: string;
  summary?: string;
  to_addr?: string;
};

type BannerMessage = {
  tone: "success" | "warning" | "error";
  text: string;
};

function stripHtmlToPlainText(html: string | undefined): string {
  if (!html) return "";
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function formatRecipientList(raw: unknown, fallback?: string): string {
  if (Array.isArray(raw)) {
    const cleaned = raw.map((item) => String(item ?? "").trim()).filter(Boolean);
    if (cleaned.length > 0) return cleaned.join("、");
  } else if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          const cleaned = parsed.map((item) => String(item ?? "").trim()).filter(Boolean);
          if (cleaned.length > 0) return cleaned.join("、");
        }
      } catch {
        // Not JSON; fall through to raw text
      }
    }
    return trimmed;
  }
  return fallback?.trim() || "";
}

function getCstDateStr(date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function extractIsoDate(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (match) return match[1];
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return getCstDateStr(parsed);
}

function diffDaysFromToday(dateStr: string, todayStr: string): number {
  const [y1, m1, d1] = dateStr.split("-").map(Number);
  const [y2, m2, d2] = todayStr.split("-").map(Number);
  const ms1 = Date.UTC(y1, m1 - 1, d1);
  const ms2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((ms1 - ms2) / 86_400_000);
}

type MailPreviewState =
  | { kind: "idle" }
  | { kind: "loading"; emailId: number }
  | { kind: "ready"; emailId: number; mail: PreviewMail }
  | { kind: "not_found"; emailId: number }
  | { kind: "error"; emailId: number; message: string };

export function ActionItemsPanel({ onSelectMailById, onCompleted, sourceEmailId, onClearSource }: ActionItemsPanelProps) {
  const [status, setStatus] = useState<"pending" | "done" | "skipped" | "all">("pending");
  const [reviewHandled, setReviewHandled] = useState(false);
  const [repliedOnly, setRepliedOnly] = useState(false);
  const [priority, setPriority] = useState<"high" | "normal" | "all">("all");
  const [items, setItems] = useState<ActionItem[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<BannerMessage | null>(null);
  const [busyItemId, setBusyItemId] = useState<number | null>(null);
  const [confirmItem, setConfirmItem] = useState<ActionItem | null>(null);
  const [skipItem, setSkipItem] = useState<ActionItem | null>(null);
  const [deleteItem, setDeleteItem] = useState<ActionItem | null>(null);
  const [previewState, setPreviewState] = useState<MailPreviewState>({ kind: "idle" });
  const loadGeneration = useRef(0);
  const previewGeneration = useRef(0);
  const bannerTimerRef = useRef<number | null>(null);

  const showBanner = (tone: BannerMessage["tone"], text: string) => {
    setBanner({ tone, text });
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
    if (tone === "success") {
      bannerTimerRef.current = window.setTimeout(() => {
        setBanner(null);
        bannerTimerRef.current = null;
      }, 3500);
    }
  };

  useEffect(() => () => {
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
  }, []);

  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const paginatedItems = items.slice((page - 1) * pageSize, page * pageSize);

  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  useEffect(() => {
    setPage(1);
    setBanner(null);
  }, [status, priority, reviewHandled, repliedOnly, sourceEmailId]);

  const loadItems = () => {
    const generation = ++loadGeneration.current;
    setLoading(true);
    fetch(`/api/action-items?status=${status}&priority=${priority}${repliedOnly ? "&replied_only=true" : reviewHandled ? "&source_triage=handled" : ""}${sourceEmailId ? `&email_id=${sourceEmailId}` : ""}`)
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "无法加载行动项");
        return data as { items: ActionItem[] };
      })
      .then((data) => {
        if (generation !== loadGeneration.current) return;
        setItems(data.items || []);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (generation !== loadGeneration.current) return;
        showBanner("error", error instanceof Error ? error.message : "无法加载行动项");
        setLoading(false);
      });
  };

  useEffect(() => {
    loadItems();
    return () => { loadGeneration.current++; };
  }, [status, priority, reviewHandled, repliedOnly, sourceEmailId]);

  const openSourcePreview = (emailId: number) => {
    const generation = ++previewGeneration.current;
    setPreviewState({ kind: "loading", emailId });
    fetch(`/api/emails/${emailId}`)
      .then(async (response) => {
        if (response.status === 404) {
          if (generation !== previewGeneration.current) return;
          setPreviewState({ kind: "not_found", emailId });
          return;
        }
        const data = await response.json();
        if (!response.ok) throw new Error(data?.message || "无法读取来源邮件");
        const mail = (data?.email ?? data) as PreviewMail | undefined;
        if (generation !== previewGeneration.current) return;
        if (!mail || typeof mail.id !== "number") {
          setPreviewState({ kind: "not_found", emailId });
          return;
        }
        setPreviewState({ kind: "ready", emailId, mail });
      })
      .catch((error: unknown) => {
        if (generation !== previewGeneration.current) return;
        setPreviewState({
          kind: "error",
          emailId,
          message: error instanceof Error ? error.message : "无法读取来源邮件",
        });
      });
  };

  const closeSourcePreview = () => {
    previewGeneration.current += 1;
    setPreviewState({ kind: "idle" });
  };

  const complete = async () => {
    if (!confirmItem || busyItemId !== null) return;
    const target = confirmItem;
    setConfirmItem(null);
    setBusyItemId(target.id);
    try {
      const response = await fetch(`/api/action-items/${target.id}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ version: target.version }),
      });
      const result = await response.json();
      if (response.status === 409) {
        showBanner("warning", "待办已在其他页面修改，已刷新，请核对后重试。");
        loadItems();
        return;
      }
      if (!response.ok) throw new Error(result.message || "行动项完成失败");
      if (result.warning) showBanner("warning", result.warning);
      else showBanner("success", "行动项已完成");
      loadItems();
      onCompleted?.();
    } catch (error: unknown) {
      showBanner("error", error instanceof Error ? error.message : "行动项完成失败");
    } finally {
      setBusyItemId(null);
    }
  };

  const updateReviewItem = async (item: ActionItem, change: { status?: "skipped" | "pending"; planned_for?: string }, text: string) => {
    if (busyItemId !== null) return;
    setBusyItemId(item.id);
    try {
      const response = await fetch(`/api/action-items/${item.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ ...change, version: item.version }),
      });
      const result = await response.json();
      if (response.status === 409) {
        showBanner("warning", "待办已在其他页面修改，已刷新，请核对后重试。");
        loadItems();
        return;
      }
      if (!response.ok) throw new Error(result.message || "待办更新失败");
      showBanner("success", text);
      loadItems();
      onCompleted?.();
    } catch (error) {
      showBanner("error", error instanceof Error ? error.message : "待办更新失败");
    } finally {
      setBusyItemId(null);
    }
  };

  const planReviewItem = (item: ActionItem) => {
    const date = getCstDateStr();
    void updateReviewItem(item, { planned_for: date }, "已安排今天，待办仍保持未完成");
  };

  const handleDelete = async () => {
    if (!deleteItem || busyItemId !== null) return;
    const target = deleteItem;
    setDeleteItem(null);
    setBusyItemId(target.id);
    try {
      const response = await fetch(`/api/action-items/${target.id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ version: target.version }),
      });
      const result = await response.json();
      if (response.status === 409) {
        showBanner("warning", "待办已在其他页面修改，已刷新，请核对后重试。");
        loadItems();
        return;
      }
      if (!response.ok) throw new Error(result.message || "删除行动项失败");
      showBanner("success", "行动项已删除");
      loadItems();
      onCompleted?.();
    } catch (error: unknown) {
      showBanner("error", error instanceof Error ? error.message : "删除行动项失败");
    } finally {
      setBusyItemId(null);
    }
  };

  const activeFilterCount = (priority !== "all" ? 1 : 0);
  const hasNarrowFilter = reviewHandled || repliedOnly || priority !== "all" || Boolean(sourceEmailId) || status !== "all";
  const cstToday = getCstDateStr();

  const resetAllFilters = () => {
    setStatus("pending");
    setReviewHandled(false);
    setRepliedOnly(false);
    setPriority("all");
    if (sourceEmailId && onClearSource) onClearSource();
  };

  const headerLeading = (
    <div className="action-items-topbar-leading ui-header-leading">
      <h1 className="action-items-title ui-header-title">行动项</h1>
      <span className="ui-header-pill action-items-count" title="邮件已处理不等于待办已完成">
        共 {items.length} 项
      </span>
      {sourceEmailId && (
        <>
          <span className="ui-header-pill">已按邮件 #{sourceEmailId} 筛选</span>
          <button type="button" className="btn btn-sm btn-secondary" onClick={onClearSource}>查看全部待办</button>
        </>
      )}
    </div>
  );

  const headerTrailing = (
    <button
      type="button"
      className="btn btn-sm btn-secondary action-items-refresh-btn"
      onClick={loadItems}
      disabled={loading}
      title="刷新待办"
      aria-label="刷新待办"
    >
      <svg
        className={`action-items-refresh-icon${loading ? " spin-icon" : ""}`}
        viewBox="0 0 24 24"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden="true"
      >
        <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
        <path d="M3 3v5h5" />
        <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
        <path d="M16 16h5v5" />
      </svg>
      <span>刷新</span>
    </button>
  );

  const previewOpen = previewState.kind !== "idle";
  const previewEmailId = previewState.kind === "idle" ? null : previewState.emailId;

  return (
    <section className="action-items-container">
      <PageHeaderPortal
        leading={headerLeading}
        trailing={headerTrailing}
        className="action-items-header"
      />

      <div className="archetype-canvas" data-canvas-size="md">
        <p className="action-items-hint sr-only">邮件已处理不等于待办已完成；当前筛选 {items.length} 项。</p>
        <SubToolbar
          className="action-items-subtoolbar"
          leading={(
            <div className="action-items-filters" role="group" aria-label="行动项筛选">
              <fieldset className="action-items-status-control">
                <legend className="sr-only">行动项状态</legend>
                {([
                  { value: "pending", label: "待处理" },
                  { value: "done", label: "已完成" },
                  { value: "skipped", label: "已跳过" },
                  { value: "all", label: "全部" },
                ] as const).map((option) => (
                  <label
                    key={option.value}
                    className={`action-items-status-option${status === option.value ? " action-items-status-option--active" : ""}`}
                  >
                    <input
                      type="radio"
                      name="action-items-status"
                      value={option.value}
                      checked={status === option.value}
                      onChange={() => {
                        setStatus(option.value);
                        if (option.value !== "pending") {
                          setReviewHandled(false);
                          setRepliedOnly(false);
                        }
                      }}
                    />
                    <span>{option.label}</span>
                  </label>
                ))}
              </fieldset>

              <button
                type="button"
                className={`action-items-filter-toggle${reviewHandled ? " action-items-filter-toggle--active" : ""}`}
                aria-label="只看邮件已处理、待办仍未完成"
                aria-pressed={reviewHandled}
                aria-describedby="action-items-review-hint"
                title="只看邮件已处理、待办仍未完成"
                onClick={() => {
                  const next = !reviewHandled;
                  setReviewHandled(next);
                  if (next) {
                    setStatus("pending");
                    setRepliedOnly(false);
                  }
                }}
              >
                <span className="action-items-filter-toggle__indicator" aria-hidden="true">
                  {reviewHandled ? "✓" : ""}
                </span>
                <span>遗留待办</span>
              </button>

              <button
                type="button"
                className={`action-items-filter-toggle${repliedOnly ? " action-items-filter-toggle--active" : ""}`}
                aria-label="只看已回复、待办仍未完成"
                aria-pressed={repliedOnly}
                aria-describedby="action-items-replied-hint"
                title="只看已回复、待办仍未完成"
                onClick={() => {
                  const next = !repliedOnly;
                  setRepliedOnly(next);
                  if (next) {
                    setStatus("pending");
                    setReviewHandled(false);
                  }
                }}
              >
                <span className="action-items-filter-toggle__indicator" aria-hidden="true">
                  {repliedOnly ? "✓" : ""}
                </span>
                <span>已回复未关闭</span>
              </button>
              <span id="action-items-review-hint" className="sr-only">只看邮件已处理、待办仍未完成</span>
              <span id="action-items-replied-hint" className="sr-only">只看已回复、待办仍未完成</span>
            </div>
          )}
          trailing={(
            <FilterPopover
              activeCount={activeFilterCount}
              onResetAll={() => setPriority("all")}
              label="优先级"
            >
              <label className={`action-items-select-field${priority !== "all" ? " action-items-select-field--active" : ""}`}>
                <span className="action-items-select-field__label">优先级</span>
                <select
                  aria-label="行动项优先级"
                  name="action-items-priority"
                  value={priority}
                  onChange={(event) => setPriority(event.target.value as typeof priority)}
                  className="action-items-select"
                >
                  <option value="all">全部</option>
                  <option value="high">高</option>
                  <option value="normal">普通</option>
                </select>
              </label>
            </FilterPopover>
          )}
        />

        {banner && (
          <div
            role={banner.tone === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`action-items-message action-items-message--${banner.tone}`}
          >
            <span className="action-items-message__text">{banner.text}</span>
            <button
              type="button"
              className="action-items-message__dismiss"
              aria-label="关闭提示"
              onClick={() => setBanner(null)}
            >
              ✕
            </button>
          </div>
        )}
        {loading && <p className="action-items-subtitle" role="status" aria-live="polite">加载中…</p>}
        {!loading && items.length === 0 && (
          <div className="action-items-empty-state">
            <p className="action-items-subtitle action-items-empty">
              没有符合条件的行动项。
            </p>
            {hasNarrowFilter && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={resetAllFilters}
              >
                重置筛选
              </button>
            )}
          </div>
        )}
        {!loading &&
          paginatedItems.map((item) => {
            const deadlineDate = extractIsoDate(item.deadline);
            const daysDiff = deadlineDate ? diffDaysFromToday(deadlineDate, cstToday) : null;
            const isOverdue = item.status === "pending" && daysDiff !== null && daysDiff < 0;
            const isDueToday = item.status === "pending" && daysDiff === 0;
            const isPlannedToday = Boolean(item.planned_for && item.planned_for <= cstToday);
            const itemBusy = busyItemId === item.id;
            const priorityLabel = item.priority === "high" ? "高优" : "普通";

            return (
              <div key={item.id} className="action-item-card">
                <div className="action-item-card__row">
                  <div className="action-item-card__main">
                    <div className="action-item-card__title-row">
                      <span
                        className={`action-item-card__dot ${
                          item.priority === "high" ? "action-item-card__dot--high" : "action-item-card__dot--normal"
                        }`}
                        aria-hidden="true"
                      />
                      <span
                        className={`action-item-card__priority-badge action-item-card__priority-badge--${
                          item.priority === "high" ? "high" : "normal"
                        }`}
                      >
                        {priorityLabel}
                      </span>
                      <strong className="action-item-card__desc">{item.description || item.task}</strong>
                      {item.status === "pending" && isPlannedToday && (
                        <span className="action-item-card__planned-badge">已安排今天</span>
                      )}
                    </div>
                    {item.outcome && item.outcome !== item.description && (
                      <p className="action-items-subtitle">交付成果：{item.outcome}</p>
                    )}
                    {item.deadline && (
                      <div className={`action-item-card__deadline${isOverdue ? " action-item-card__deadline--overdue" : ""}`}>
                        截止：{formatThreadDate(item.deadline)}
                        {isOverdue && daysDiff !== null ? `（已逾期 ${Math.abs(daysDiff)} 天）` : ""}
                        {isDueToday ? "（今日截止）" : ""}
                      </div>
                    )}
                  </div>
                  <div className="action-item-card__actions">
                    {reviewHandled && item.status === "pending" && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={itemBusy}
                        onClick={() => planReviewItem(item)}
                      >
                        安排今天继续跟进
                      </button>
                    )}
                    {!reviewHandled && item.status === "pending" && !isPlannedToday && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={itemBusy}
                        onClick={() => planReviewItem(item)}
                      >
                        安排今天
                      </button>
                    )}
                    {item.status === "pending" && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={itemBusy}
                        onClick={() => setSkipItem(item)}
                      >
                        跳过 / 不需要
                      </button>
                    )}
                    {item.status !== "pending" && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={itemBusy}
                        onClick={() => void updateReviewItem(item, { status: "pending" }, "已重开待办")}
                      >
                        重开待办
                      </button>
                    )}
                    {item.status === "pending" && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary action-item__complete-button"
                        disabled={itemBusy}
                        aria-label={`将行动项“${item.description || item.task}”标记为已完成`}
                        title="标记为已完成"
                        onClick={() => setConfirmItem(item)}
                      >
                        <span aria-hidden="true">✓</span>
                        标记完成
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-icon btn-ghost action-item__delete-button"
                      disabled={itemBusy}
                      aria-label={`删除行动项“${item.description || item.task}”`}
                      onClick={() => setDeleteItem(item)}
                      title="删除行动项"
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M2.5 4h11" />
                        <path d="M5.5 4V2.75A.75.75 0 0 1 6.25 2h3.5a.75.75 0 0 1 .75.75V4" />
                        <path d="M4 4l.6 9.1a1 1 0 0 0 1 .9h4.8a1 1 0 0 0 1-.9L12 4" />
                        <path d="M6.75 7v4.25M9.25 7v4.25" />
                      </svg>
                    </button>
                  </div>
                </div>
                <div className="action-item-card__footer">
                  <button
                    type="button"
                    onClick={() => item.email_id && openSourcePreview(item.email_id)}
                    className="action-item-card__source"
                    disabled={!item.email_id}
                  >
                    <UiIcon name="mail" size={13} /> {item.subject || "来源邮件"} {item.from_name ? `· ${item.from_name}` : ""}
                  </button>
                  {status === "all" && (
                    <span className="action-item-card__status">
                      {item.status === "pending" ? "待处理" : item.status === "done" ? "已完成" : item.status === "skipped" ? "已跳过" : item.status}
                    </span>
                  )}
                </div>
              </div>
            );
          })}

        {!loading && items.length > 0 && (
          <MailboxPagination
            page={page}
            pageCount={totalPages}
            total={items.length}
            limit={pageSize}
            unit="项"
            pageSizeOptions={[10, 20, 50]}
            onPageChange={setPage}
            onLimitChange={(nextSize) => {
              setPageSize(nextSize);
              setPage(1);
            }}
          />
        )}
      </div>

      <SideDrawer
        open={previewOpen}
        title={previewState.kind === "ready" ? (previewState.mail.subject || "来源邮件预览") : "来源邮件预览"}
        subtitle={previewState.kind === "ready" ? `${previewState.mail.from_name || previewState.mail.from_addr || previewState.mail.from_email || ""} · ${formatThreadDate(previewState.mail.date)}` : undefined}
        width="wide"
        onClose={closeSourcePreview}
        headerActions={
          previewState.kind === "ready" && previewEmailId !== null && onSelectMailById ? (
            <button
              type="button"
              className="btn btn-xs btn-primary"
              onClick={() => {
                const targetId = previewEmailId;
                closeSourcePreview();
                onSelectMailById(targetId);
              }}
            >
              在收件箱中打开
            </button>
          ) : undefined
        }
      >
        {previewState.kind === "loading" && (
          <p className="action-items-subtitle" role="status">正在加载来源邮件…</p>
        )}
        {previewState.kind === "not_found" && (
          <p className="action-items-subtitle" role="status">未找到该来源邮件，可能已被移除或尚未同步。</p>
        )}
        {previewState.kind === "error" && (
          <div className="action-items-message action-items-message--warning" role="alert">
            <span>{previewState.message}</span>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              onClick={() => openSourcePreview(previewState.emailId)}
            >
              重试
            </button>
          </div>
        )}
        {previewState.kind === "ready" && (() => {
          const mail = previewState.mail;
          const recipients = formatRecipientList(mail.to_list, mail.to_addr);
          const bodyText =
            mail.text_body?.trim() ||
            mail.body_text?.trim() ||
            mail.body_clean?.trim() ||
            mail.summary?.trim() ||
            stripHtmlToPlainText(mail.html_body) ||
            mail.snippet?.trim() ||
            "暂无纯文本正文预览。";
          return (
            <article className="action-item-preview" data-testid="action-item-mail-preview">
              <div className="action-item-preview__meta">
                <span>发件人：{mail.from_name || mail.from_addr || mail.from_email || "未知"}</span>
                {recipients && <span>收件人：{recipients}</span>}
              </div>
              <pre className="action-item-preview__body">{bodyText}</pre>
            </article>
          );
        })()}
      </SideDrawer>

      <ConfirmModal
        isOpen={Boolean(confirmItem)}
        title="确认完成行动项"
        message={confirmItem?.feishu_linked ? "该行动项关联飞书任务；WebUI 只会完成本地待办，飞书任务不会自动联动。" : "确认将此行动项标记为已完成？可在“已完成”筛选中查看或重开。"}
        confirmText="确认完成"
        cancelText="取消"
        onConfirm={complete}
        onCancel={() => setConfirmItem(null)}
      />

      <ConfirmModal
        isOpen={Boolean(skipItem)}
        title="确认跳过待办"
        message={skipItem?.feishu_linked ? "仅将本地待办标记为跳过；关联飞书任务不会自动关闭。" : "确认这项工作不再需要完成？可在“已跳过”筛选中查看。"}
        confirmText="确认跳过"
        cancelText="取消"
        onConfirm={() => {
          if (!skipItem) return;
          const target = skipItem;
          setSkipItem(null);
          void updateReviewItem(target, { status: "skipped" }, "已跳过本地待办");
        }}
        onCancel={() => setSkipItem(null)}
      />

      <ConfirmModal
        isOpen={Boolean(deleteItem)}
        title="确认删除行动项"
        message={`确定要删除行动项“${deleteItem?.description || deleteItem?.task || ""}”吗？此操作将记录审计日志。`}
        confirmText="删除"
        cancelText="取消"
        onConfirm={handleDelete}
        onCancel={() => setDeleteItem(null)}
      />
    </section>
  );
}
