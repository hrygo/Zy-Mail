import React, { useEffect, useRef, useState } from "react";
import { JobResponse, JobStatus } from "../types";

interface JobsPanelProps {
  onRunSync: (type: "fetch" | "fetchSent") => void;
}

function formatDuration(startedAt?: string, finishedAt?: string): string {
  if (!startedAt) return "—";
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return "—";
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

function jobTypeLabel(type?: JobStatus["type"]): string {
  return type === "fetch" ? "增量同步收件" : "增量同步发件";
}

function jobStateLabel(status?: JobStatus["status"]): string {
  if (status === "succeeded") return "已完成";
  if (status === "failed") return "失败";
  if (status === "interrupted") return "已中断";
  return "运行中…";
}

type SyncLogSummary = {
  added: number;
  updated: number;
  skipped: number;
  errors: number;
  hasStructured: boolean;
};

function extractMetric(text: string, pattern: RegExp): number | null {
  const matches = [...text.matchAll(pattern)];
  if (matches.length === 0) return null;
  const last = matches[matches.length - 1];
  const val = Number(last[1]);
  return Number.isFinite(val) ? val : null;
}

export function parseSyncLogSummary(rawLog?: string, status?: JobStatus["status"]): SyncLogSummary {
  const text = rawLog || "";
  const added = extractMetric(text, /(?:["']?(?:inserted|added)["']?\s*[:=]\s*|新增\s*[:=：]?\s*)(\d+)/gi);
  const updated = extractMetric(text, /(?:["']?(?:updated|enriched)["']?\s*[:=]\s*|更新\s*[:=：]?\s*)(\d+)/gi);
  const skipped = extractMetric(text, /(?:["']?skipped["']?\s*[:=]\s*|跳过\s*[:=：]?\s*)(\d+)/gi);
  const parsedErrors = extractMetric(text, /(?:["']?(?:errors?|failed)["']?\s*[:=]\s*|(?:错误|失败)\s*[:=：]?\s*)(\d+)/gi);
  const errorLines = text
    ? text.split("\n").filter((line) => /error|failed|exception|ERR/i.test(line)).length
    : 0;
  const errors = parsedErrors ?? (errorLines > 0 ? errorLines : status === "failed" ? 1 : 0);
  const hasStructured = added !== null || updated !== null || skipped !== null || parsedErrors !== null || errorLines > 0 || status === "succeeded" || status === "failed" || status === "interrupted";
  return {
    added: added ?? 0,
    updated: updated ?? 0,
    skipped: skipped ?? 0,
    errors,
    hasStructured,
  };
}

export function JobsPanel({ onRunSync }: JobsPanelProps) {
  const [job, setJob] = useState<JobStatus | null>(null);
  const [history, setHistory] = useState<JobStatus[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [elapsedTime, setElapsedTime] = useState("00:00");
  const [historyFilter, setHistoryFilter] = useState<"all" | "failed">("all");
  const logTerminalRef = useRef<HTMLPreElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let disposed = false;
    const fetchJobStatus = () => {
      fetch("/api/jobs")
        .then((res) => res.json())
        .then((data: JobResponse) => {
          if (disposed) return;
          setJob(data.current ?? data.running ?? null);
          setHistory(data.history || []);
        })
        .catch(() => {});
    };
    fetchJobStatus();
    const interval = setInterval(fetchJobStatus, 2000);
    return () => {
      disposed = true;
      clearInterval(interval);
    };
  }, []);

  const activeDisplayJob = selectedJobId
    ? history.find((item) => item.id === selectedJobId) || job
    : job;

  useEffect(() => {
    if (activeDisplayJob?.status === "running") {
      const updateTimer = () => setElapsedTime(formatDuration(activeDisplayJob.startedAt));
      updateTimer();
      const timer = setInterval(updateTimer, 1000);
      return () => clearInterval(timer);
    }
    setElapsedTime(activeDisplayJob ? formatDuration(activeDisplayJob.startedAt, activeDisplayJob.finishedAt) : "00:00");
  }, [activeDisplayJob]);

  useEffect(() => {
    if (!selectedJobId && logTerminalRef.current) {
      logTerminalRef.current.scrollTop = logTerminalRef.current.scrollHeight;
    }
  }, [activeDisplayJob?.log, selectedJobId]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const handleCopyLogs = () => {
    if (!activeDisplayJob?.log || !navigator.clipboard?.writeText) return;
    Promise.resolve(navigator.clipboard.writeText(activeDisplayJob.log))
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => {});
  };

  const renderColorizedLog = (rawLog?: string) => {
    if (!rawLog) return "暂无终端输出日志。可使用上方按钮启动同步。";
    return rawLog.split("\n").map((line, index) => {
      let className = "";
      if (/error|failed|exception|ERR/i.test(line)) className = "sync-log-line--error";
      else if (/success|completed|inserted|✓/i.test(line)) className = "sync-log-line--success";
      else if (/warn|warning/i.test(line)) className = "sync-log-line--warn";
      else if (/\[info\]|starting|fetching|scanning/i.test(line)) className = "sync-log-line--info";
      return <div key={index} className={className}>{line || " "}</div>;
    });
  };

  const statusClass = activeDisplayJob?.status || "idle";
  const logSummary = activeDisplayJob ? parseSyncLogSummary(activeDisplayJob.log, activeDisplayJob.status) : null;
  const filteredHistory = historyFilter === "failed"
    ? history.filter((item) => item.status === "failed" || item.status === "interrupted")
    : history;

  return (
    <section className="jobs-panel" aria-labelledby="jobs-panel-title">
      <header className="jobs-panel__header">
        <div>
          <div className="jobs-panel__eyebrow">后台同步</div>
          <h2 id="jobs-panel-title" className="jobs-panel__title">同步任务与实时日志</h2>
          <p className="jobs-panel__subtitle">在此查看同步进度、历史任务与终端输出。</p>
        </div>
        <div className="jobs-panel__actions jobs-panel__actions--sync">
          <button type="button" className="btn btn-sm btn-primary" disabled={job?.status === "running"} onClick={() => { setSelectedJobId(null); onRunSync("fetch"); }}>
            启动收件同步
          </button>
          <button type="button" className="btn btn-sm btn-secondary" disabled={job?.status === "running"} onClick={() => { setSelectedJobId(null); onRunSync("fetchSent"); }}>
            启动发件同步
          </button>
        </div>
      </header>

      <div className="jobs-panel__status-grid" aria-live="polite">
        <div className="jobs-panel__status-card jobs-panel__status-card--current">
          <span className={`jobs-panel__state-dot jobs-panel__state-dot--${statusClass} ${statusClass === "running" ? "pulse-active" : ""}`} />
          <div>
            <span className="jobs-panel__metric-label">当前任务</span>
            <strong>{activeDisplayJob ? jobTypeLabel(activeDisplayJob.type) : "准备同步"}</strong>
          </div>
          {selectedJobId !== null && <button type="button" className="btn btn-xs btn-tint-blue" onClick={() => setSelectedJobId(null)}>切回最新任务</button>}
        </div>
        <div className="jobs-panel__status-card">
          <span className="jobs-panel__metric-label">耗时</span>
          <strong className="tabular-nums">{activeDisplayJob ? elapsedTime : "—"}</strong>
        </div>
        <div className="jobs-panel__status-card">
          <span className="jobs-panel__metric-label">执行状态</span>
          <strong className={`jobs-panel__state-text jobs-panel__state-text--${statusClass}`}>{activeDisplayJob ? jobStateLabel(activeDisplayJob.status) : "待启动"}</strong>
        </div>
      </div>

      <div className="jobs-panel__content">
        <div className="jobs-panel__log-section">
          <div className="jobs-panel__section-heading"><div><span className="jobs-panel__section-kicker">实时输出</span><h3>终端日志</h3></div><button type="button" className="btn btn-sm btn-tint-amber" disabled={!activeDisplayJob?.log} onClick={handleCopyLogs}>{copied ? "✓ 已复制日志" : "复制终端日志"}</button></div>
          {logSummary?.hasStructured && (
            <div className="jobs-panel__summary-card" role="region" aria-label="同步结果摘要">
              <div className="jobs-panel__summary-metric">
                <span className="jobs-panel__summary-label">新增邮件</span>
                <strong>{logSummary.added}</strong>
              </div>
              <div className="jobs-panel__summary-metric">
                <span className="jobs-panel__summary-label">更新</span>
                <strong>{logSummary.updated}</strong>
              </div>
              <div className="jobs-panel__summary-metric">
                <span className="jobs-panel__summary-label">跳过</span>
                <strong>{logSummary.skipped}</strong>
              </div>
              <div className={`jobs-panel__summary-metric ${logSummary.errors > 0 ? "jobs-panel__summary-metric--error" : ""}`}>
                <span className="jobs-panel__summary-label">错误数</span>
                <strong>{logSummary.errors}</strong>
              </div>
            </div>
          )}
          <pre ref={logTerminalRef} className="sync-log-viewer jobs-panel__log" aria-live="polite">{renderColorizedLog(activeDisplayJob?.log)}</pre>
        </div>

        <aside className="jobs-panel__history" aria-label="历史任务记录">
          <div className="jobs-panel__section-heading">
            <div><span className="jobs-panel__section-kicker">最近运行</span><h3>历史任务</h3></div>
            <div className="jobs-panel__history-filters" role="group" aria-label="历史状态筛选">
              <button
                type="button"
                className={`btn btn-xs ${historyFilter === "all" ? "btn-primary" : "btn-secondary"}`}
                aria-pressed={historyFilter === "all"}
                onClick={() => setHistoryFilter("all")}
              >
                全部 ({history.length})
              </button>
              <button
                type="button"
                className={`btn btn-xs ${historyFilter === "failed" ? "btn-primary" : "btn-secondary"}`}
                aria-pressed={historyFilter === "failed"}
                onClick={() => setHistoryFilter("failed")}
              >
                失败 ({history.filter((item) => item.status === "failed" || item.status === "interrupted").length})
              </button>
            </div>
          </div>
          {filteredHistory.length === 0 ? <p className="jobs-panel__empty">{historyFilter === "failed" ? "暂无失败的历史任务。" : "暂无历史任务。"}</p> : (
            <div className="jobs-panel__history-list">
              {filteredHistory.map((item) => {
                const isSelected = (selectedJobId ?? job?.id) === item.id;
                return <button key={item.id} type="button" aria-current={isSelected ? "true" : undefined} className={`jobs-panel__history-item ${isSelected ? "jobs-panel__history-item--selected" : ""}`} onClick={() => setSelectedJobId(item.id)}>
                  <span className={`jobs-panel__history-state jobs-panel__history-state--${item.status}`} aria-hidden="true" />
                  <span><b>#{item.id}</b> {item.type === "fetch" ? "收件" : "发件"}</span>
                  <span>{jobStateLabel(item.status)}</span>
                </button>;
              })}
            </div>
          )}
        </aside>
      </div>
    </section>
  );
}
