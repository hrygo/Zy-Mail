import React, { useEffect, useState } from "react";

export interface MailboxPaginationProps {
  page: number;
  pageCount: number;
  total: number;
  limit: number;
  loading?: boolean;
  unit?: string;
  pageSizeOptions?: number[];
  className?: string;
  onPageChange: (page: number) => void;
  onLimitChange?: (limit: number) => void;
}

export function MailboxPagination({
  page,
  pageCount,
  total,
  limit,
  loading = false,
  unit = "封",
  pageSizeOptions = [10, 20, 30, 50, 100, 200],
  className,
  onPageChange,
  onLimitChange,
}: MailboxPaginationProps) {
  const [pageInput, setPageInput] = useState<string>("");

  useEffect(() => {
    setPageInput("");
  }, [page, limit, pageCount]);

  const handlePageInputSubmit = (e: React.FormEvent | React.KeyboardEvent | React.FocusEvent) => {
    e.preventDefault();
    const trimmed = pageInput.trim();
    if (!trimmed) {
      setPageInput("");
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isNaN(parsed)) {
      const clamped = Math.min(Math.max(1, parsed), Math.max(1, pageCount));
      if (clamped !== page) {
        onPageChange(clamped);
      }
    }
    setPageInput("");
  };

  return (
    <footer className={className ? `mailbox-panel__footer mailbox-panel__footer--compact ${className}` : "mailbox-panel__footer mailbox-panel__footer--compact"}>
      {/* Left: Range and Total info e.g. "1-100 / 1014 封" */}
      <div className="mailbox-pagination__range">
        <span className="mailbox-pagination__range-current">
          {total === 0 ? "0" : `${(page - 1) * limit + 1}-${Math.min(total, page * limit)}`}
        </span>
        <span className="mailbox-pagination__range-separator" aria-hidden="true">/</span>
        <span>{total} {unit}</span>
      </div>

      {/* Center: Clean pagination button group */}
      <div className="mailbox-pagination" role="navigation" aria-label="分页导航">
        <button
          type="button"
          aria-label="首页"
          title="首页"
          disabled={page <= 1 || loading}
          onClick={() => onPageChange(1)}
          className="btn btn-xs btn-secondary mailbox-pagination__edge"
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
            <polyline points="11 17 6 12 11 7" />
            <polyline points="18 17 13 12 18 7" />
          </svg>
          <span className="sr-only">首页</span>
        </button>

        <button
          type="button"
          aria-label="上一页"
          title="上一页"
          disabled={page <= 1 || loading}
          onClick={() => onPageChange(page - 1)}
          className="btn btn-xs btn-secondary"
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
            <polyline points="15 18 9 12 15 6" />
          </svg>
          <span className="sr-only">上页</span>
        </button>

        <div className="mailbox-pagination__jump">
          <input
            type="text"
            className="pagination-page-input"
            value={pageInput !== "" ? pageInput : page}
            onChange={(e) => setPageInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handlePageInputSubmit(e);
            }}
            onBlur={handlePageInputSubmit}
            aria-label="跳转页码"
          />
          <span className="mailbox-pagination__page-count">/{Math.max(1, pageCount)}</span>
        </div>

        <button
          type="button"
          aria-label="下一页"
          title="下一页"
          disabled={page >= pageCount || loading}
          onClick={() => onPageChange(page + 1)}
          className="btn btn-xs btn-secondary"
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
            <polyline points="9 18 15 12 9 6" />
          </svg>
          <span className="sr-only">下页</span>
        </button>

        <button
          type="button"
          aria-label="末页"
          title="末页"
          disabled={page >= pageCount || loading}
          onClick={() => onPageChange(pageCount)}
          className="btn btn-xs btn-secondary mailbox-pagination__edge"
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
            <polyline points="13 17 18 12 13 7" />
            <polyline points="6 17 11 12 6 7" />
          </svg>
          <span className="sr-only">末页</span>
        </button>
      </div>

      {/* Right: Sleek Page Size Selector */}
      {onLimitChange ? (
        <label className="mailbox-limit-select">
          <span className="sr-only">每页条数</span>
          <select
            value={limit}
            onChange={(event) => onLimitChange(Number.parseInt(event.target.value, 10) || pageSizeOptions[0] || 30)}
            aria-label="每页条数"
            title="选择每页显示条数"
          >
            {pageSizeOptions.map((opt) => (
              <option key={opt} value={opt}>{opt}/页</option>
            ))}
            {!pageSizeOptions.includes(limit) && (
              <option value={limit}>{limit}/页</option>
            )}
          </select>
        </label>
      ) : null}
    </footer>
  );
}
