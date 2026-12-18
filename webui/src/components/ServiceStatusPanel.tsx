import { useCallback, useEffect, useMemo, useState } from "react";
import { StatusComponent, SystemStatus } from "../types";
import "../styles/service-status.css";

function StatusIcon({ kind, className }: { kind: "activity" | "alert" | "clock" | "key" | "refresh" | "shield" | "terminal"; className?: string }) {
  switch (kind) {
    case "activity":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
        </svg>
      );
    case "alert":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      );
    case "clock":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </svg>
      );
    case "key":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <circle cx="7.5" cy="15.5" r="5.5" />
          <path d="m21 2-9.6 9.6" />
          <path d="m15.5 7.5 3 3L22 7l-3-3" />
        </svg>
      );
    case "refresh":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
          <path d="M16 16h5v5" />
        </svg>
      );
    case "shield":
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "terminal":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <rect width="20" height="14" x="2" y="3" rx="2" />
          <line x1="8" y1="21" x2="16" y2="21" />
          <line x1="12" y1="17" x2="12" y2="21" />
          <polyline points="7 9 10 12 7 15" />
          <line x1="12" y1="15" x2="17" y2="15" />
        </svg>
      );
  }
}

export interface ServiceStatusPanelProps {
  onLogin?: () => void;
  onRetrySync?: (type: "fetch" | "fetchSent") => void;
  onOpenJobs?: () => void;
  syncRunning?: boolean;
}

const COMPONENT_LABELS: Record<string, string> = {
  "service.local": "本地服务",
  "coremail.session": "邮箱会话认证",
  "sync.inbound": "收件增量同步",
  "sync.outbound": "发件增量同步",
  "workspace.search": "工作区检索索引",
  "feishu.bot": "飞书通知通道",
  "obsidian.sync": "Obsidian 知识写入",
};

const STATE_PRIORITY: Record<StatusComponent["state"], number> = {
  failed: 0,
  needs_action: 1,
  stale: 2,
  not_started: 3,
  unknown: 4,
  healthy: 5,
  disabled: 6,
};

const OVERALL_META: Record<
  SystemStatus["overall"],
  { label: string; tone: SystemStatus["overall"] }
> = {
  healthy: { label: "运行正常", tone: "healthy" },
  needs_action: { label: "需要处理", tone: "needs_action" },
  failed: { label: "部分异常", tone: "failed" },
  stale: { label: "数据陈旧", tone: "stale" },
  unknown: { label: "状态未知", tone: "unknown" },
};

function getComponentStateLabel(state: StatusComponent["state"]): string {
  switch (state) {
    case "healthy":
      return "正常";
    case "needs_action":
      return "需处理";
    case "failed":
      return "失败";
    case "stale":
      return "陈旧";
    case "not_started":
      return "尚未开始";
    case "disabled":
      return "未启用";
    case "unknown":
    default:
      return "未知/外部";
  }
}

function getComponentDisplayName(id: string): string {
  return COMPONENT_LABELS[id] ?? id;
}

function formatTimestamp(value?: string | null): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const now = new Date();
  const sameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();
  const hh = String(parsed.getHours()).padStart(2, "0");
  const mm = String(parsed.getMinutes()).padStart(2, "0");
  const ss = String(parsed.getSeconds()).padStart(2, "0");
  if (sameDay) {
    return `${hh}:${mm}:${ss}`;
  }
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const day = String(parsed.getDate()).padStart(2, "0");
  return `${month}-${day} ${hh}:${mm}`;
}

function formatClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function renderFlowCell(value: boolean | string) {
  if (typeof value === "boolean") {
    return (
      <span className={`service-status-flow-pill ${value ? "is-enabled" : "is-disabled"}`}>
        {value ? "是" : "否"}
      </span>
    );
  }
  return value;
}

export function ServiceStatusPanel({
  onLogin,
  onRetrySync,
  onOpenJobs,
  syncRunning = false,
}: ServiceStatusPanelProps) {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);

  const loadStatus = useCallback(() => {
    setLoading(true);
    setError(null);
    fetch("/api/status")
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || "无法获取系统状态");
        return data as SystemStatus;
      })
      .then((data) => {
        setStatus(data);
        setCheckedAt(new Date());
        setLoading(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "获取状态失败");
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const sortedComponents = useMemo(() => {
    if (!status) return [];
    return [...status.components].sort(
      (a, b) => (STATE_PRIORITY[a.state] ?? 99) - (STATE_PRIORITY[b.state] ?? 99),
    );
  }, [status]);

  const summary = useMemo(() => {
    if (!status) return null;
    const total = status.components.length;
    const healthyCount = status.components.filter((c) => c.state === "healthy").length;
    const issueCount = status.components.filter(
      (c) => c.state === "failed" || c.state === "needs_action" || c.state === "stale",
    ).length;

    const sessionComp =
      status.components.find((c) => c.id === "coremail.session") ??
      status.components.find((c) => c.id.includes("session"));

    const syncComps = status.components.filter((c) => c.id.startsWith("sync."));
    const latestSuccessMs = syncComps.reduce<{ ms: number; raw: string } | null>((best, comp) => {
      if (!comp.last_success_at) return best;
      const ms = new Date(comp.last_success_at).getTime();
      if (Number.isNaN(ms)) {
        return best ?? { ms: 0, raw: comp.last_success_at };
      }
      if (!best || ms > best.ms) {
        return { ms, raw: comp.last_success_at };
      }
      return best;
    }, null);

    const nextExpectedRaw = syncComps.find((c) => c.next_expected_at)?.next_expected_at ?? null;
    const syncHasFailure = syncComps.some((c) => c.state === "failed" || c.state === "needs_action");
    const syncHasStale = syncComps.some((c) => c.state === "stale");

    return {
      total,
      healthyCount,
      issueCount,
      sessionComp,
      syncComps,
      latestSuccessText: latestSuccessMs ? formatTimestamp(latestSuccessMs.raw) : null,
      nextExpectedText: formatTimestamp(nextExpectedRaw),
      syncTone: syncHasFailure ? "failed" : syncHasStale ? "stale" : "healthy",
    };
  }, [status]);

  const overallMeta = status ? OVERALL_META[status.overall] ?? OVERALL_META.unknown : null;

  return (
    <section
      className="service-status-page"
      data-testid="service-status-page"
      aria-labelledby="service-status-title"
    >
      <header className="service-status-header">
        <div className="service-status-header-main">
          <span className="service-status-eyebrow">系统健康与隐私边界</span>
          <div className="service-status-title-row">
            <h1 id="service-status-title" className="service-status-title">
              服务状态
            </h1>
            {overallMeta && (
              <span
                className={`service-status-overall-pill is-${overallMeta.tone}`}
                data-testid="service-status-overall"
              >
                <span className="service-status-overall-dot" aria-hidden="true" />
                {overallMeta.label}
              </span>
            )}
          </div>
          <p className="service-status-subtitle">
            实时检测本地组件运行状态，并清晰披露端到端数据流向与隐私边界
          </p>
        </div>

        <div className="service-status-header-actions">
          {checkedAt && (
            <span className="service-status-checked-at">
              最近检测 {formatClock(checkedAt)}
            </span>
          )}
          {onOpenJobs && (
            <button
              type="button"
              onClick={onOpenJobs}
              className="btn btn-sm btn-secondary"
            >
              <StatusIcon kind="terminal" />
              查看同步记录
            </button>
          )}
          <button
            type="button"
            onClick={loadStatus}
            disabled={loading}
            className="btn btn-sm btn-secondary"
          >
            <StatusIcon kind="refresh" className={loading ? "service-status-spin" : undefined} />
            {loading ? "检测中…" : "重新检测"}
          </button>
        </div>
      </header>

      <div className="service-status-body" aria-busy={loading}>
        {error && (
          <div className="service-status-error" role="alert">
            <div className="service-status-error-text">
              <StatusIcon kind="alert" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={loadStatus}
              disabled={loading}
              className="btn btn-xs btn-secondary"
            >
              重新检测
            </button>
          </div>
        )}

        {loading && !status && (
          <div className="service-status-loading">
            <StatusIcon kind="refresh" className="service-status-spin" />
            <span>正在检测系统组件与数据流状态…</span>
          </div>
        )}

        {status && summary && (
          <>
            {/* Tier 1: Top KPI Summary Strip */}
            <div className="service-status-kpi-grid" data-testid="service-status-kpi-grid">
              <div className="service-status-kpi-card">
                <div className="service-status-kpi-top">
                  <span className="service-status-kpi-label">
                    <StatusIcon kind="activity" />
                    组件健康度
                  </span>
                </div>
                <div className="service-status-kpi-value-row">
                  <span
                    className={`service-status-kpi-value ${
                      summary.issueCount > 0 ? `is-${status.overall}` : "is-healthy"
                    }`}
                  >
                    {summary.healthyCount} / {summary.total}
                  </span>
                </div>
                <div className="service-status-kpi-sub">
                  {summary.issueCount > 0
                    ? `${summary.issueCount} 项组件需要关注或处理`
                    : "核心运行组件均处于健康状态"}
                </div>
              </div>

              <div className="service-status-kpi-card">
                <div className="service-status-kpi-top">
                  <span className="service-status-kpi-label">
                    <StatusIcon kind="key" />
                    会话与认证
                  </span>
                </div>
                <div className="service-status-kpi-value-row">
                  <span
                    className={`service-status-kpi-value ${
                      summary.sessionComp ? `is-${summary.sessionComp.state}` : ""
                    }`}
                  >
                    {summary.sessionComp
                      ? getComponentStateLabel(summary.sessionComp.state)
                      : "未上报"}
                  </span>
                  {summary.sessionComp?.action === "login" && onLogin && (
                    <button
                      type="button"
                      onClick={onLogin}
                      className="btn btn-xs btn-primary"
                    >
                      去登录
                    </button>
                  )}
                </div>
                <div className="service-status-kpi-sub">
                  {summary.sessionComp?.message ?? "暂无邮箱会话状态信息"}
                </div>
              </div>

              <div className="service-status-kpi-card">
                <div className="service-status-kpi-top">
                  <span className="service-status-kpi-label">
                    <StatusIcon kind="clock" />
                    同步时效
                  </span>
                </div>
                <div className="service-status-kpi-value-row">
                  <span className={`service-status-kpi-value is-${summary.syncTone}`}>
                    {summary.latestSuccessText
                      ? summary.latestSuccessText
                      : summary.syncTone === "failed"
                        ? "同步异常"
                        : summary.syncTone === "stale"
                          ? "同步陈旧"
                          : "等待同步"}
                  </span>
                </div>
                <div className="service-status-kpi-sub">
                  {summary.nextExpectedText
                    ? `下次预计 ${summary.nextExpectedText}`
                    : summary.syncComps.length > 0
                      ? `已监控 ${summary.syncComps.length} 项增量同步通道`
                      : "未检测到同步通道"}
                </div>
              </div>
            </div>

            {/* Tier 2: Component Monitor Cards */}
            <section className="service-status-section" aria-labelledby="service-status-components-heading">
              <div className="service-status-section-head">
                <div className="service-status-section-title-group">
                  <h2 id="service-status-components-heading" className="service-status-section-title">
                    组件状态监控
                  </h2>
                  <span className="service-status-section-count">{sortedComponents.length} 项</span>
                </div>
                {summary.issueCount > 0 && (
                  <span className="service-status-section-hint">异常与待处理组件已置顶显示</span>
                )}
              </div>

              <div className="service-status-comp-grid">
                {sortedComponents.map((comp) => {
                  const retryType =
                    comp.action === "retry_outbound"
                      ? "fetchSent"
                      : comp.action === "retry_inbound" || comp.action === "retry_sync"
                        ? "fetch"
                        : null;
                  const lastSuccess = formatTimestamp(comp.last_success_at);
                  const lastAttempt = formatTimestamp(comp.last_attempt_at);
                  const nextExpected = formatTimestamp(comp.next_expected_at);
                  const hasMeta = Boolean(lastSuccess || lastAttempt || nextExpected);
                  const showJobsShortcut =
                    Boolean(onOpenJobs) &&
                    comp.id.startsWith("sync.") &&
                    (comp.state === "failed" || comp.state === "stale");
                  const hasActions = Boolean(
                    (comp.action === "login" && onLogin) ||
                      (retryType && onRetrySync) ||
                      showJobsShortcut,
                  );

                  return (
                    <article
                      key={comp.id}
                      className={`service-status-comp-card is-${comp.state}`}
                      data-testid={`status-component-${comp.id}`}
                    >
                      <div className="service-status-comp-head">
                        <div className="service-status-comp-identity">
                          <span className="service-status-comp-name">
                            {getComponentDisplayName(comp.id)}
                          </span>
                          <code className="service-status-comp-id">{comp.id}</code>
                        </div>
                        <span className={`service-status-badge is-${comp.state}`}>
                          {getComponentStateLabel(comp.state)}
                        </span>
                      </div>

                      <p className="service-status-comp-message">{comp.message}</p>

                      {hasMeta && (
                        <div className="service-status-comp-meta">
                          {lastSuccess && (
                            <span className="service-status-comp-meta-item">
                              上次成功：{lastSuccess}
                            </span>
                          )}
                          {lastAttempt && (
                            <span className="service-status-comp-meta-item">
                              上次尝试：{lastAttempt}
                            </span>
                          )}
                          {nextExpected && (
                            <span className="service-status-comp-meta-item">
                              下次预计：{nextExpected}
                            </span>
                          )}
                        </div>
                      )}

                      {hasActions && (
                        <div className="service-status-comp-actions">
                          {comp.action === "login" && onLogin && (
                            <button
                              type="button"
                              onClick={onLogin}
                              className="btn btn-xs btn-primary"
                            >
                              去登录
                            </button>
                          )}
                          {retryType && onRetrySync && (
                            <button
                              type="button"
                              onClick={() => onRetrySync(retryType)}
                              disabled={syncRunning}
                              className="btn btn-xs btn-secondary"
                            >
                              {retryType === "fetchSent" ? "重试发件同步" : "重试收件同步"}
                            </button>
                          )}
                          {showJobsShortcut && onOpenJobs && (
                            <button
                              type="button"
                              onClick={onOpenJobs}
                              className="btn btn-xs btn-secondary"
                            >
                              查看同步记录
                            </button>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>

            {/* Tier 3: Data Flow & Privacy Boundary Table */}
            <section className="service-status-section" aria-labelledby="service-status-privacy-heading">
              <div className="service-status-section-head">
                <div className="service-status-section-title-group">
                  <StatusIcon kind="shield" />
                  <h2 id="service-status-privacy-heading" className="service-status-section-title">
                    数据流向与隐私边界
                  </h2>
                </div>
                <span className="service-status-section-hint">
                  端到端说明本地落盘、Agent 加工与外部推送范围
                </span>
              </div>

              <div className="service-status-table-card">
                <table className="service-status-table">
                  <thead>
                    <tr>
                      <th>数据类别</th>
                      <th>本地存储</th>
                      <th>Agent 处理</th>
                      <th>飞书发送</th>
                      <th>Obsidian 写入</th>
                    </tr>
                  </thead>
                  <tbody>
                    {status.data_flows.map((row) => (
                      <tr key={row.category}>
                        <td className="service-status-table-category">{row.category}</td>
                        <td>{renderFlowCell(row.local_storage)}</td>
                        <td>{renderFlowCell(row.agent_processing)}</td>
                        <td>{row.feishu_dispatch}</td>
                        <td>{row.obsidian_write}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </div>
    </section>
  );
}
