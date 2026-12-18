import React, { useEffect, useRef, useState } from "react";
import { ActionItem } from "../types";
import { formatThreadDate } from "../thread-view";
import { ConfirmModal } from "./ConfirmModal";
import { UiIcon } from "./ui/SvgIcon";

interface ActionItemsPanelProps {
  onSelectMailById?: (id: number) => void;
  onCompleted?: () => void;
  sourceEmailId?: number | null;
  onClearSource?: () => void;
}

export function ActionItemsPanel({ onSelectMailById, onCompleted, sourceEmailId, onClearSource }: ActionItemsPanelProps) {
  const [status, setStatus] = useState<"pending" | "done" | "skipped" | "all">("pending");
  const [reviewHandled, setReviewHandled] = useState(false);
  const [repliedOnly, setRepliedOnly] = useState(false);
  const [priority, setPriority] = useState<"high" | "normal" | "all">("all");
  const [items, setItems] = useState<ActionItem[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmItem, setConfirmItem] = useState<ActionItem | null>(null);
  const [skipItem, setSkipItem] = useState<ActionItem | null>(null);
  const loadGeneration = useRef(0);

  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const paginatedItems = items.slice((page - 1) * pageSize, page * pageSize);

  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  useEffect(() => {
    setPage(1);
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
        setMessage(error instanceof Error ? error.message : "无法加载行动项");
        setLoading(false);
      });
  };

  useEffect(() => {
    loadItems();
    return () => { loadGeneration.current++; };
  }, [status, priority, reviewHandled, repliedOnly, sourceEmailId]);

  const complete = async () => {
    if (!confirmItem) return;
    const target = confirmItem;
    setConfirmItem(null);
    try {
      const response = await fetch(`/api/action-items/${target.id}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ version: target.version }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "行动项完成失败");
      if (result.warning) setMessage(result.warning);
      else setMessage("行动项已完成");
      loadItems();
      onCompleted?.();
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : "行动项完成失败");
    }
  };

  const updateReviewItem = async (item: ActionItem, change: { status?: "skipped" | 'pending'; planned_for?: string }, text: string) => {
    try {
      const response = await fetch(`/api/action-items/${item.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ ...change, version: item.version }),
      });
      const result = await response.json();
      if(response.status===409){setMessage('待办已在其他页面修改，已刷新，请核对后重试。');loadItems();return;}
      if (!response.ok) throw new Error(result.message || "待办更新失败");
      setMessage(text);
      loadItems();
      onCompleted?.();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "待办更新失败");
    }
  };
  const planReviewItem = (item: ActionItem) => {
    const date = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
    void updateReviewItem(item, { planned_for: date }, "已安排今天，待办仍保持未完成");
  };

  const [deleteItem, setDeleteItem] = useState<ActionItem | null>(null);

  const handleDelete = async () => {
    if (!deleteItem) return;
    const target = deleteItem;
    setDeleteItem(null);
    try {
      const response = await fetch(`/api/action-items/${target.id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "删除行动项失败");
      setMessage("行动项已删除");
      loadItems();
      onCompleted?.();
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : "删除行动项失败");
    }
  };

  return (
    <section className="action-items-container">
      <div className="action-items-header">
        <div>
          <h2 className="action-items-title">行动项</h2>
          <p className="action-items-subtitle">邮件已处理不等于待办已完成；当前筛选 {items.length} 项。</p>
          {sourceEmailId && (
            <button type="button" className="btn btn-sm btn-secondary" onClick={onClearSource}>查看全部待办</button>
          )}
        </div>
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
            <svg
              className="action-items-select-chevron"
              viewBox="0 0 12 12"
              width="12"
              height="12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m3 4.5 3 3 3-3" />
            </svg>
          </label>

          <button
            type="button"
            className="btn btn-secondary action-items-refresh-btn"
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
        </div>
        <span id="action-items-review-hint" className="sr-only">只看邮件已处理、待办仍未完成</span>
        <span id="action-items-replied-hint" className="sr-only">只看已回复、待办仍未完成</span>
      </div>

      {message && (
        <div
          role="status"
          aria-live="polite"
          className={`action-items-message ${
            message.includes("失败") || message.includes("重试")
              ? "action-items-message--warning"
              : "action-items-message--success"
          }`}
        >
          {message}
        </div>
      )}
      {loading && <p className="action-items-subtitle" role="status" aria-live="polite">加载中…</p>}
      {!loading && items.length === 0 && (
        <p className="action-items-subtitle" style={{ textAlign: "center", padding: 30 }}>
          没有符合条件的行动项。
        </p>
      )}
      {!loading &&
        paginatedItems.map((item) => (
          <div key={item.id} className="action-item-card">
            <div className="action-item-card__row">
              <div className="action-item-card__main">
                <div className="action-item-card__title-row">
                  <span
                    className={`action-item-card__dot ${
                      item.priority === "high" ? "action-item-card__dot--high" : "action-item-card__dot--normal"
                    }`}
                  />
                  <strong className="action-item-card__desc">{item.description || item.task}</strong>
                </div>
                {item.outcome&&item.outcome!==item.description&&<p className="action-items-subtitle">交付成果：{item.outcome}</p>}
                {item.deadline && <div className="action-item-card__deadline">截止：{formatThreadDate(item.deadline)}</div>}
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {reviewHandled && item.status === "pending" && (
                  <>
                    <button type="button" className="btn btn-sm btn-secondary" onClick={() => planReviewItem(item)}>安排今天继续跟进</button>
                  </>
                )}
                {item.status === "pending" && (
                  <button type="button" className="btn btn-sm btn-secondary" onClick={()=>setSkipItem(item)}>跳过 / 不需要</button>
                )}
                {item.status !== 'pending' && (
                  <button type="button" className="btn btn-sm btn-secondary" onClick={()=>void updateReviewItem(item,{status:'pending'},'已重开待办')}>重开待办</button>
                )}
                {item.status === "pending" && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary action-item__complete-button"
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
                  className="btn btn-icon btn-secondary action-item__delete-button"
                  aria-label={`删除行动项“${item.description || item.task}”`}
                  onClick={() => setDeleteItem(item)}
                  title="删除行动项"
                >
                  <span aria-hidden="true">✕</span>
                </button>
              </div>
            </div>
            <button
              type="button"
              onClick={() => item.email_id && onSelectMailById?.(item.email_id)}
              className="action-item-card__source"
              style={{ cursor: item.email_id ? "pointer" : "default" }}
            >
              <UiIcon name="mail" size={13} /> {item.subject || "来源邮件"} {item.from_name ? `· ${item.from_name}` : ""}
            </button>
            <span className="action-item-card__status">{item.status}</span>
          </div>
        ))}

      {!loading && items.length > 0 && (
        <footer className="action-items-pagination" role="navigation" aria-label="行动项分页导航">
          <div className="action-items-pagination__info">
            <span>
              第 <strong>{(page - 1) * pageSize + 1}-{Math.min(items.length, page * pageSize)}</strong> 项
            </span>
            <span className="action-items-pagination__separator">/</span>
            <span>共 {items.length} 项</span>
          </div>

          <div className="action-items-pagination__controls">
            <label className="action-items-pagination__size">
              <span className="sr-only">每页显示条数</span>
              <select
                aria-label="每页条数"
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
                className="action-items-pagination__select"
              >
                <option value={10}>10 项/页</option>
                <option value={20}>20 项/页</option>
                <option value={50}>50 项/页</option>
              </select>
            </label>

            <div className="action-items-pagination__buttons">
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                disabled={page <= 1}
                onClick={() => setPage(1)}
                title="首页"
                aria-label="首页"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <polyline points="11 17 6 12 11 7" />
                  <polyline points="18 17 13 12 18 7" />
                </svg>
                <span className="sr-only">首页</span>
              </button>

              <button
                type="button"
                className="btn btn-xs btn-secondary"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                title="上一页"
                aria-label="上一页"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <polyline points="15 18 9 12 15 6" />
                </svg>
                <span className="sr-only">上一页</span>
              </button>

              <span className="action-items-pagination__pages" aria-current="page">
                {page} / {totalPages}
              </span>

              <button
                type="button"
                className="btn btn-xs btn-secondary"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                title="下一页"
                aria-label="下一页"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
                <span className="sr-only">下一页</span>
              </button>

              <button
                type="button"
                className="btn btn-xs btn-secondary"
                disabled={page >= totalPages}
                onClick={() => setPage(totalPages)}
                title="末页"
                aria-label="末页"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <polyline points="13 17 18 12 13 7" />
                  <polyline points="6 17 11 12 6 7" />
                </svg>
                <span className="sr-only">末页</span>
              </button>
            </div>
          </div>
        </footer>
      )}

      <ConfirmModal
        isOpen={Boolean(confirmItem)}
        title="确认完成行动项"
        message={confirmItem?.feishu_linked ? "该行动项关联飞书任务；WebUI 只会完成本地待办，飞书任务不会自动联动。" : "确认将此行动项从 pending 标记为 done？"}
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
