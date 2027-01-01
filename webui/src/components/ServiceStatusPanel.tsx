import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { JobResponse, JobStatus, StatusComponent, SystemStatus } from "../types";
import { PageHeaderPortal } from "./ui";
import { parseSyncLogSummary } from "./JobModal";
import "../styles/service-status.css";

type IconKind =
  | "activity"
  | "alert"
  | "check"
  | "chevron"
  | "clock"
  | "copy"
  | "download"
  | "key"
  | "plug"
  | "refresh"
  | "server"
  | "shield"
  | "terminal"
  | "upload";

function StatusIcon({ kind, className }: { kind: IconKind; className?: string }) {
  switch (kind) {
    case "activity":
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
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
    case "check":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <path d="M20 6 9 17l-5-5" />
        </svg>
      );
    case "chevron":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <polyline points="9 18 15 12 9 6" />
        </svg>
      );
    case "clock":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </svg>
      );
    case "copy":
      return (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
        </svg>
      );
    case "download":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      );
    case "upload":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
      );
    case "key":
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <circle cx="7.5" cy="15.5" r="5.5" />
          <path d="m21 2-9.6 9.6" />
          <path d="m15.5 7.5 3 3L22 7l-3-3" />
        </svg>
      );
    case "plug":
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <path d="M12 22v-5" />
          <path d="M9 8V2" />
          <path d="M15 8V2" />
          <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
        </svg>
      );
    case "refresh":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
          <path d="M16 16h5v5" />
        </svg>
      );
    case "server":
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <rect width="20" height="8" x="2" y="2" rx="2" ry="2" />
          <rect width="20" height="8" x="2" y="14" rx="2" ry="2" />
          <line x1="6" x2="6.01" y1="6" y2="6" />
          <line x1="6" x2="6.01" y1="18" y2="18" />
        </svg>
      );
    case "shield":
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "terminal":
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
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
  onStatusChange?: (status: SystemStatus) => void;
  syncRunning?: boolean;
  activeJobType?: "fetch" | "fetchSent" | null;
  initialSection?: "activity";
  embedded?: boolean;
  focusNonce?: number;
}

type ConnectionTone = "healthy" | "needs_action" | "failed" | "stale" | "muted";

interface ConnectionRowModel {
  key: string;
  icon: IconKind;
  title: string;
  description: string;
  badgeLabel: string;
  tone: ConnectionTone;
  priority: number;
  actions: Array<{
    key: string;
    label: string;
    primary?: boolean;
    disabled?: boolean;
    onClick: () => void;
  }>;
}

const COMPONENT_LABELS: Record<string, string> = {
  "service.local": "本地服务",
  "coremail.session": "邮箱会话认证",
  "sync.inbound": "收件增量同步",
  "sync.outbound": "发件增量同步",
  "pipeline.daily": "晨间日报",
  "search.index": "全文检索索引",
  "workspace.search": "工作区检索索引",
  "integration.feishu": "飞书通知通道",
  "feishu.bot": "飞书通知通道",
  "integration.obsidian": "Obsidian 知识写入",
  "obsidian.sync": "Obsidian 知识写入",
  "knowledge.store": "知识库存储",
  "knowledge.index": "知识检索索引",
  "workspace.operations": "工作区操作台账",
  "automation.agent": "Agent 自动化",
};

const NON_CORE_STATUS_COMPONENTS = new Set(["automation.agent", "pipeline.daily"]);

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
  SystemStatus["overall"] | "syncing",
  { label: string; tone: SystemStatus["overall"] | "syncing" }
> = {
  healthy: { label: "运行正常", tone: "healthy" },
  syncing: { label: "正在同步", tone: "syncing" },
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

function formatDuration(startedAt?: string, finishedAt?: string): string {
  if (!startedAt) return "—";
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return "—";
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}分${secs > 0 ? `${secs}秒` : ""}`;
}

function formatJobTitle(type?: JobStatus["type"]): string {
  return type === "fetchSent" ? "发件增量同步" : "收件增量同步";
}

function formatJobBadge(status?: JobStatus["status"]): string {
  if (status === "succeeded") return "已完成";
  if (status === "failed") return "失败";
  if (status === "interrupted") return "已中断";
  return "同步中…";
}

function formatJobSummaryText(job: JobStatus): string {
  if (job.status === "running") {
    return "正在从邮箱服务器拉取最新邮件…";
  }
  const parsed = parseSyncLogSummary(job.log, job.status);
  if (job.status === "failed" || job.status === "interrupted") {
    if (job.error?.trim()) return job.error.trim();
    return parsed.errors > 0 ? `同步未完成，发现 ${parsed.errors} 项错误` : "同步未完成，点击展开查看日志";
  }
  if (parsed.added > 0 && parsed.errors > 0) {
    return `新增 ${parsed.added} 封邮件，${parsed.errors} 封待重试`;
  }
  if (parsed.added > 0) {
    return `新增 ${parsed.added} 封邮件${parsed.updated > 0 ? ` · 更新 ${parsed.updated} 封` : ""}`;
  }
  if (parsed.updated > 0) {
    return `更新 ${parsed.updated} 封邮件`;
  }
  return "已是最新，暂无新邮件";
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

function renderColorizedLog(rawLog?: string) {
  if (!rawLog) return "暂无终端输出日志。";
  return rawLog.split("\n").map((line, index) => {
    let className = "";
    if (/error|failed|exception|ERR/i.test(line)) className = "sync-log-line--error";
    else if (/success|completed|inserted|✓/i.test(line)) className = "sync-log-line--success";
    else if (/warn|warning/i.test(line)) className = "sync-log-line--warn";
    else if (/\[info\]|starting|fetching|scanning/i.test(line)) className = "sync-log-line--info";
    return (
      <div key={index} className={className}>
        {line || " "}
      </div>
    );
  });
}

function formatJobReadableDetails(job: JobStatus): Array<{ label: string; value: string }> {
  const details: Array<{ label: string; value: string }> = [
    { label: "同步类型", value: formatJobTitle(job.type) },
    { label: "执行状态", value: formatJobBadge(job.status) },
  ];
  const raw = job.log?.trim() || "";
  if (raw) {
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof parsed.kind === "string") {
          details.push({
            label: "方向",
            value: parsed.kind === "outbound" ? "发件箱" : parsed.kind === "inbound" ? "收件箱" : parsed.kind,
          });
        }
        if (typeof parsed.scanned === "number") details.push({ label: "扫描邮件", value: `${parsed.scanned} 封` });
        if (typeof parsed.inserted === "number") details.push({ label: "新增入库", value: `${parsed.inserted} 封` });
        if (typeof parsed.updated === "number") details.push({ label: "更新记录", value: `${parsed.updated} 封` });
        if (typeof parsed.skipped === "number") details.push({ label: "跳过", value: `${parsed.skipped} 封` });
        if (typeof parsed.errors === "number") details.push({ label: "错误", value: `${parsed.errors} 项` });
        if (typeof parsed.duration_ms === "number") details.push({ label: "耗时", value: `${(parsed.duration_ms / 1000).toFixed(1)} 秒` });
      } catch {
        // Skip non-JSON log lines.
      }
    }
  }
  if (job.error?.trim()) details.push({ label: "错误信息", value: job.error.trim() });
  return details;
}

export function ServiceStatusPanel({
  onLogin,
  onRetrySync,
  onStatusChange,
  syncRunning = false,
  activeJobType = null,
  initialSection,
  embedded = false,
  focusNonce = 0,
}: ServiceStatusPanelProps) {

  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);

  const [currentJob, setCurrentJob] = useState<JobStatus | null>(null);
  const [jobHistory, setJobHistory] = useState<JobStatus[]>([]);
  const [jobsLoaded, setJobsLoaded] = useState<boolean>(false);
  const [activityFilter, setActivityFilter] = useState<"all" | "failed">("all");
  const [showAllJobs, setShowAllJobs] = useState<boolean>(false);
  const [expandedJobId, setExpandedJobId] = useState<number | null>(null);
  const [copiedJobId, setCopiedJobId] = useState<number | null>(null);
  const [privacyOpen, setPrivacyOpen] = useState<boolean>(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState<boolean>(false);
  const [copiedDiag, setCopiedDiag] = useState<boolean>(false);

  const activitySectionRef = useRef<HTMLElement | null>(null);
  const pendingActivityScrollRef = useRef(false);
  const prevRunningJobIdRef = useRef<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
        onStatusChange?.(data);
        setCheckedAt(new Date());
        setLoading(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "获取状态失败");
        setLoading(false);
      });
  }, [onStatusChange]);

  const loadJobs = useCallback(() => {
    fetch("/api/jobs")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: JobResponse | null) => {
        if (!data) return;
        const active = data.current ?? data.running ?? null;
        const history = Array.isArray(data.history) ? data.history : [];
        setCurrentJob(active);
        setJobHistory(history);
        setJobsLoaded(true);

        const activeRunningId = active?.status === "running" ? active.id : null;
        if (prevRunningJobIdRef.current !== null && activeRunningId === null) {
          loadStatus();
        }
        prevRunningJobIdRef.current = activeRunningId;
      })
      .catch(() => {
        setJobsLoaded(true);
      });
  }, [loadStatus]);

  useEffect(() => {
    loadStatus();
    loadJobs();
  }, [loadStatus, loadJobs]);

  const isJobRunning = syncRunning || currentJob?.status === "running";

  useEffect(() => {
    const intervalMs = isJobRunning ? 2000 : 15000;
    const timer = setInterval(loadJobs, intervalMs);
    return () => clearInterval(timer);
  }, [isJobRunning, loadJobs]);

  useEffect(() => {
    pendingActivityScrollRef.current = initialSection === "activity";
  }, [initialSection, focusNonce]);

  useEffect(() => {
    if (pendingActivityScrollRef.current && !loading && activitySectionRef.current) {
      pendingActivityScrollRef.current = false;
      activitySectionRef.current.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
  }, [initialSection, focusNonce, loading, status]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const sortedComponents = useMemo(() => {
    if (!status) return [];
    return [...status.components].sort(
      (a, b) => (STATE_PRIORITY[a.state] ?? 99) - (STATE_PRIORITY[b.state] ?? 99),
    );
  }, [status]);

  const mergedJobs = useMemo(() => {
    const list: JobStatus[] = [];
    const seen = new Set<number>();
    if (currentJob) {
      list.push(currentJob);
      seen.add(currentJob.id);
    }
    for (const item of jobHistory) {
      if (!seen.has(item.id)) {
        list.push(item);
        seen.add(item.id);
      }
    }
    return list;
  }, [currentJob, jobHistory]);

  const failedJobsCount = useMemo(
    () => mergedJobs.filter((item) => item.status === "failed" || item.status === "interrupted").length,
    [mergedJobs],
  );

  const DEFAULT_VISIBLE_JOBS_LIMIT = 10;
  const visibleJobs = useMemo(
    () =>
      activityFilter === "failed"
        ? mergedJobs.filter((item) => item.status === "failed" || item.status === "interrupted")
        : mergedJobs,
    [activityFilter, mergedJobs],
  );
  const displayedJobs = useMemo(
    () => (showAllJobs ? visibleJobs : visibleJobs.slice(0, DEFAULT_VISIBLE_JOBS_LIMIT)),
    [showAllJobs, visibleJobs],
  );

  const summary = useMemo(() => {
    if (!status) return null;
    const byId = new Map(status.components.map((c) => [c.id, c]));
    const sessionComp =
      byId.get("coremail.session") ?? status.components.find((c) => c.id.includes("session"));
    const inboundComp = byId.get("sync.inbound");
    const outboundComp = byId.get("sync.outbound");
    const localComp = byId.get("service.local");
    const searchComp = byId.get("search.index") ?? byId.get("workspace.search");
    const feishuComp = byId.get("integration.feishu") ?? byId.get("feishu.bot");
    const obsidianComp = byId.get("integration.obsidian") ?? byId.get("obsidian.sync");

    const syncComps = [inboundComp, outboundComp].filter(Boolean) as StatusComponent[];
    const nextExpectedRaw = syncComps.find((c) => c.next_expected_at)?.next_expected_at ?? null;
    const healthyCount = status.components.filter((c) => c.state === "healthy").length;
    const issueCount = status.components.filter(
      (c) =>
        !NON_CORE_STATUS_COMPONENTS.has(c.id)
        && (c.state === "failed" || c.state === "needs_action" || c.state === "stale"),
    ).length;

    return {
      total: status.components.length,
      healthyCount,
      issueCount,
      sessionComp,
      inboundComp,
      outboundComp,
      localComp,
      searchComp,
      feishuComp,
      obsidianComp,
      inboundSuccessText: formatTimestamp(inboundComp?.last_success_at),
      outboundSuccessText: formatTimestamp(outboundComp?.last_success_at),
      nextExpectedText: formatTimestamp(nextExpectedRaw),
    };
  }, [status]);

  const connectionRows = useMemo<ConnectionRowModel[]>(() => {
    if (!summary) return [];
    const rows: ConnectionRowModel[] = [];

    const sessionNeedsLogin = summary.sessionComp?.state === "needs_action" && summary.sessionComp.action === "login";
    const sessionNeedsAction = summary.sessionComp?.state === "needs_action";
    const sessionConnFailed = summary.sessionComp?.state === "failed";

    if (summary.sessionComp) {
      const comp = summary.sessionComp;
      const tone: ConnectionTone =
        comp.state === "healthy"
          ? "healthy"
          : comp.state === "needs_action"
            ? "needs_action"
            : comp.state === "failed"
              ? "failed"
              : comp.state === "stale"
                ? "stale"
                : "muted";
      const badgeLabel =
        comp.state === "healthy"
          ? "已登录"
          : comp.state === "needs_action"
            ? "登录已过期"
            : getComponentStateLabel(comp.state);
      rows.push({
        key: "account",
        icon: "key",
        title: "邮箱账号与登录",
        description: comp.message || "邮箱登录凭证有效，可正常收发邮件",
        badgeLabel,
        tone,
        priority: STATE_PRIORITY[comp.state] ?? 5,
        actions:
          comp.action === "login" && onLogin
            ? [{ key: "login", label: "去登录", primary: !sessionNeedsLogin, onClick: onLogin }]
            : [],
      });
    }

    if (summary.inboundComp || summary.outboundComp) {
      const inComp = summary.inboundComp;
      const outComp = summary.outboundComp;
      const states = [inComp?.state, outComp?.state].filter(Boolean) as StatusComponent["state"][];
      const worstPriority = Math.min(...states.map((s) => STATE_PRIORITY[s] ?? 5));
      const inFailed = inComp?.state === "failed" || inComp?.state === "needs_action";
      const outFailed = outComp?.state === "failed" || outComp?.state === "needs_action";
      const anyStale = states.includes("stale");
      const allHealthy = states.length > 0 && states.every((s) => s === "healthy");
      const tone: ConnectionTone =
        inFailed || outFailed ? "failed" : sessionNeedsAction || sessionConnFailed ? "muted" : anyStale ? "stale" : allHealthy ? "healthy" : "muted";
      const badgeLabel = isJobRunning
        ? "同步中…"
        : inFailed && outFailed
          ? "收发同步异常"
          : inFailed
            ? "收件同步失败"
            : outFailed
              ? "发件同步失败"
              : sessionNeedsAction
                ? "待登录后同步"
                : sessionConnFailed
                  ? "连接待恢复"
                  : anyStale
                    ? "同步待更新"
                    : allHealthy
                      ? "同步正常"
                      : "等待首次同步";

      const descParts: string[] = [];
      if (inFailed && inComp?.message) descParts.push(inComp.message);
      if (outFailed && outComp?.message) descParts.push(outComp.message);
      if (descParts.length === 0) {
        if (sessionNeedsAction) {
          descParts.push("请先重新登录邮箱，登录后自动恢复收发同步");
        } else if (sessionConnFailed) {
          descParts.push("暂时无法连接邮箱，网络恢复后自动同步");
        } else {
          if (summary.inboundSuccessText) descParts.push(`收件更新于 ${summary.inboundSuccessText}`);
          if (summary.outboundSuccessText) descParts.push(`发件更新于 ${summary.outboundSuccessText}`);
          if (descParts.length === 0) {
            descParts.push(inComp?.message || outComp?.message || "增量同步通道已就绪");
          }
        }
      }

      const actions: ConnectionRowModel["actions"] = [];
      if (onRetrySync && (inComp?.action === "retry_inbound" || inComp?.action === "retry_sync" || inFailed)) {
        actions.push({
          key: "retry-inbound",
          label: "重试收件同步",
          primary: true,
          disabled: isJobRunning,
          onClick: () => onRetrySync("fetch"),
        });
      }
      if (onRetrySync && (outComp?.action === "retry_outbound" || outFailed)) {
        actions.push({
          key: "retry-outbound",
          label: "重试发件同步",
          primary: !inFailed,
          disabled: isJobRunning,
          onClick: () => onRetrySync("fetchSent"),
        });
      }

      rows.push({
        key: "sync",
        icon: "refresh",
        title: "邮件收发同步",
        description: descParts.join(" · "),
        badgeLabel,
        tone,
        priority: worstPriority,
        actions,
      });
    }

    if (summary.localComp || summary.searchComp) {
      const local = summary.localComp;
      const search = summary.searchComp;
      const states = [local?.state, search?.state].filter(Boolean) as StatusComponent["state"][];
      const worstPriority = Math.min(...states.map((s) => STATE_PRIORITY[s] ?? 5));
      const hasErr = states.includes("failed") || states.includes("needs_action");
      const notStarted = !hasErr && search?.state === "not_started";
      const tone: ConnectionTone = hasErr ? "failed" : notStarted ? "muted" : "healthy";
      const badgeLabel = hasErr ? "异常" : notStarted ? "索引待建立" : "运行正常";
      const description = hasErr
        ? local?.state === "failed"
          ? local.message
          : search?.message || "本地服务出现异常"
        : notStarted
          ? search?.message || "本地服务正常，工作区知识索引尚未开始"
          : "本地数据库与全文检索索引运行正常";

      rows.push({
        key: "local",
        icon: "server",
        title: "本地服务与全文检索",
        description,
        badgeLabel,
        tone,
        priority: worstPriority,
        actions: [],
      });
    }

    const extComps = [summary.feishuComp, summary.obsidianComp].filter(Boolean) as StatusComponent[];
    if (extComps.length > 0) {
      const allDisabled = extComps.every((c) => c.state === "disabled");
      const anyFailed = extComps.some((c) => c.state === "failed" || c.state === "needs_action");
      const tone: ConnectionTone = anyFailed ? "failed" : allDisabled ? "muted" : "healthy";
      const badgeLabel = anyFailed ? "连接异常" : allDisabled ? "未启用" : "已联动";
      const description = allDisabled
        ? "飞书通知与 Obsidian 知识写入当前未启用，不影响正常收发邮件"
        : extComps.map((c) => `${getComponentDisplayName(c.id)}：${getComponentStateLabel(c.state)}`).join(" · ");

      rows.push({
        key: "extensions",
        icon: "plug",
        title: "外部扩展联动",
        description,
        badgeLabel,
        tone,
        priority: anyFailed ? 0 : allDisabled ? 6 : 5,
        actions: [],
      });
    }

    return rows.sort((a, b) => a.priority - b.priority);
  }, [summary, isJobRunning, onLogin, onRetrySync]);

  const effectiveOverall = isJobRunning
    ? "syncing"
    : status?.overall ?? "unknown";
  const overallMeta = status || isJobRunning
    ? OVERALL_META[effectiveOverall] ?? OVERALL_META.unknown
    : null;

  const heroCopy = useMemo(() => {
    if (isJobRunning) {
      const kindText = (activeJobType ?? currentJob?.type) === "fetchSent" ? "发件箱" : "收件箱";
      return {
        tone: "syncing" as const,
        title: `正在同步${kindText}…`,
        desc: "正在从邮箱服务器拉取最新邮件，完成后会自动更新收发列表与状态。",
      };
    }
    if (!status) {
      return {
        tone: "unknown" as const,
        title: "正在检测连接状态…",
        desc: "正在核查本地服务、邮箱会话与增量同步通道。",
      };
    }
    if (status.overall === "needs_action" || summary?.sessionComp?.state === "needs_action") {
      return {
        tone: "needs_action" as const,
        title: "需要重新登录邮箱",
        desc: summary?.sessionComp?.message || "邮箱登录凭证已过期，重新登录后即可恢复自动收发同步。",
      };
    }
    if (status.overall === "failed") {
      return {
        tone: "failed" as const,
        title: "部分同步或服务出现异常",
        desc: "最近一次同步未完整完成，您可以直接重试或展开下方同步记录查看原因。",
      };
    }
    if (status.overall === "stale") {
      const mailSyncStale =
        summary?.inboundComp?.state === "stale" || summary?.outboundComp?.state === "stale";
      if (mailSyncStale) {
        return {
          tone: "stale" as const,
          title: "邮件同步已有一段时间未更新",
          desc: "建议立即手动同步一次，确保本地邮箱与服务器保持最新。",
        };
      }
      const staleNames = status.components
        .filter((c) => c.state === "stale")
        .map((c) => {
          if (c.id === "pipeline.daily") return "晨间日报";
          if (c.id === "search.index") return "全文索引";
          if (c.id === "knowledge.index") return "知识索引";
          if (c.id.includes("session")) return "邮箱会话";
          return c.id;
        });
      return {
        tone: "stale" as const,
        title: "部分任务或索引待更新",
        desc:
          staleNames.length > 0
            ? `邮件收发正常；以下项待更新：${staleNames.join("、")}。`
            : "邮件收发正常，部分非实时任务或索引有待更新。",
      };
    }
    return {
      tone: "healthy" as const,
      title: "一切就绪，邮件保持最新",
      desc: "本地服务与邮箱连接均运行正常，正在按计划自动同步新邮件。",
    };
  }, [isJobRunning, activeJobType, currentJob?.type, status, summary?.sessionComp, summary?.inboundComp?.state, summary?.outboundComp?.state]);

  const handleCopyJobLog = (job: JobStatus) => {
    if (!job.log || !navigator.clipboard?.writeText) return;
    Promise.resolve(navigator.clipboard.writeText(job.log))
      .then(() => {
        setCopiedJobId(job.id);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedJobId(null), 2000);
      })
      .catch(() => {});
  };

  const handleCopyDiagnostics = () => {
    if (!status || !navigator.clipboard?.writeText) return;
    const payload = {
      checked_at: checkedAt?.toISOString() ?? new Date().toISOString(),
      overall: status.overall,
      components: status.components,
      recent_jobs: mergedJobs.slice(0, 5).map((j) => ({
        id: j.id,
        type: j.type,
        status: j.status,
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
        error: j.error,
      })),
    };
    Promise.resolve(navigator.clipboard.writeText(JSON.stringify(payload, null, 2)))
      .then(() => {
        setCopiedDiag(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedDiag(false), 2000);
      })
      .catch(() => {});
  };

  const handleRefreshAll = () => {
    loadStatus();
    loadJobs();
  };

  const needsLoginPrimary =
    !isJobRunning &&
    Boolean(onLogin) &&
    (status?.overall === "needs_action" || summary?.sessionComp?.action === "login");

  const mailSyncStale =
    summary?.inboundComp?.state === "stale" || summary?.outboundComp?.state === "stale";
  const showHeroSyncActions =
    Boolean(onRetrySync)
    && !needsLoginPrimary
    && (isJobRunning || status?.overall === "failed" || mailSyncStale);

  const topbarLeadingContent = (
    <div className="sync-status-topbar-leading ui-header-leading">
      <h1 id="service-status-title" className="sync-status-topbar-title ui-header-title">
        同步与状态
      </h1>
      {overallMeta && (
        <span
          className={`service-status-overall-pill ui-header-pill is-${overallMeta.tone}`}
          data-testid="service-status-overall"
        >
          <span className="service-status-overall-dot" aria-hidden="true" />
          {overallMeta.label}
        </span>
      )}
    </div>
  );

  const topbarTrailingContent = (
    <button
      type="button"
      onClick={handleRefreshAll}
      disabled={loading}
      className="btn btn-sm btn-ghost sync-hero-refresh"
      title="重新检测系统与同步状态"
    >
      <StatusIcon kind="refresh" className={loading ? "service-status-spin" : undefined} />
      {loading ? "检测中…" : "重新检测"}
    </button>
  );

  const SectionHeading = embedded ? "h3" : "h2";

  return (
    <section
      className="service-status-page"
      data-testid="service-status-page"
      aria-labelledby="service-status-title"
    >
      {embedded ? (
        <div className="settings-section-head settings-section-head--row">
          <div className="settings-section-head__lead">
            <div className="settings-section-head__title-line">
              <h2 id="service-status-title">账户与同步</h2>
              {overallMeta && (
                <span
                  className={`service-status-overall-pill ui-header-pill is-${overallMeta.tone}`}
                  data-testid="service-status-overall"
                >
                  <span className="service-status-overall-dot" aria-hidden="true" />
                  {overallMeta.label}
                </span>
              )}
            </div>
            <p>管理邮箱会话登录状态、增量同步健康度与最近同步记录</p>
          </div>
          {topbarTrailingContent}
        </div>
      ) : (
        <PageHeaderPortal
          leading={topbarLeadingContent}
          trailing={topbarTrailingContent}
          className="sync-status-inline-header"
        />
      )}

      <div className="service-status-container archetype-canvas" data-canvas-size="sm" aria-busy={loading}>
        {error && (
          <div className="service-status-error" role="alert">
            <div className="service-status-error-text">
              <StatusIcon kind="alert" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={handleRefreshAll}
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
            <span>正在检测连接状态与同步记录…</span>
          </div>
        )}

        {/* Layer 1: Hero Status Card */}
        {(status || isJobRunning) && (
          <section
            className={`sync-hero-card is-${heroCopy.tone}`}
            data-testid="sync-status-hero"
          >
            <div className="sync-hero-main">
              <div className={`sync-hero-badge is-${heroCopy.tone}`} aria-hidden="true">
                {heroCopy.tone === "syncing" ? (
                  <StatusIcon kind="refresh" className="service-status-spin" />
                ) : heroCopy.tone === "healthy" ? (
                  <StatusIcon kind="check" />
                ) : (
                  <StatusIcon kind="alert" />
                )}
              </div>
              <div className="sync-hero-copy">
                <SectionHeading className="sync-hero-title">{heroCopy.title}</SectionHeading>
                <p className="sync-hero-desc">{heroCopy.desc}</p>
              </div>
              <div className="sync-hero-actions">
                {needsLoginPrimary && onLogin ? (
                  <button
                    type="button"
                    onClick={onLogin}
                    className="btn btn-sm btn-primary"
                  >
                    <StatusIcon kind="key" />
                    去登录
                  </button>
                ) : showHeroSyncActions && onRetrySync ? (
                  <button
                    type="button"
                    onClick={() => onRetrySync("fetch")}
                    disabled={isJobRunning}
                    aria-busy={isJobRunning}
                    className="btn btn-sm btn-primary"
                  >
                    <StatusIcon
                      kind={isJobRunning ? "refresh" : "download"}
                      className={isJobRunning ? "service-status-spin" : undefined}
                    />
                    {isJobRunning ? "同步中…" : heroCopy.tone === "failed" ? "重试收件同步" : "同步收件"}
                  </button>
                ) : null}

                {showHeroSyncActions && onRetrySync && (
                  <button
                    type="button"
                    onClick={() => onRetrySync("fetchSent")}
                    disabled={isJobRunning}
                    className="btn btn-sm btn-secondary"
                  >
                    <StatusIcon kind="upload" />
                    同步发件
                  </button>
                )}

              </div>
            </div>

            <div className="sync-hero-meta">
              <div className="sync-hero-meta-item">
                <span className="sync-hero-meta-label">收件上次同步</span>
                <span className="sync-hero-meta-value">
                  {summary?.inboundSuccessText ?? "暂无记录"}
                </span>
              </div>
              <div className="sync-hero-meta-item">
                <span className="sync-hero-meta-label">发件上次同步</span>
                <span className="sync-hero-meta-value">
                  {summary?.outboundSuccessText ?? "暂无记录"}
                </span>
              </div>
              <div className="sync-hero-meta-item">
                <span className="sync-hero-meta-label">下次自动同步</span>
                <span className="sync-hero-meta-value">
                  {summary?.nextExpectedText ?? "按计划自动运行"}
                </span>
              </div>
              <div className="sync-hero-meta-item">
                <span className="sync-hero-meta-label">最近检测</span>
                <span className="sync-hero-meta-value">
                  {checkedAt ? formatClock(checkedAt) : "—"}
                </span>
              </div>
            </div>
          </section>
        )}

        {/* Layer 2: Core Connections & Services (Apple Settings Grouped Inset List) */}
        {status && connectionRows.length > 0 && (
          <section className="sync-section" aria-labelledby="sync-connections-heading">
            <div className="sync-section-head">
              <SectionHeading id="sync-connections-heading" className="sync-section-title">
                连接与核心服务
              </SectionHeading>
              {summary && summary.issueCount > 0 && (
                <span className="sync-section-hint">需关注项已置顶</span>
              )}
            </div>

            <div className="sync-inset-group" data-testid="sync-connection-list">
              {connectionRows.map((row) => (
                <div
                  key={row.key}
                  className={`sync-inset-row is-${row.tone}`}
                  data-testid={`connection-row-${row.key}`}
                >
                  <div className={`sync-inset-icon is-${row.tone}`} aria-hidden="true">
                    <StatusIcon kind={row.icon} />
                  </div>
                  <div className="sync-inset-copy">
                    <div className="sync-inset-title-line">
                      <span className="sync-inset-title">{row.title}</span>
                    </div>
                    <p className="sync-inset-desc">{row.description}</p>
                  </div>
                  <div className="sync-inset-trailing">
                    {row.actions.map((action) => (
                      <button
                        key={action.key}
                        type="button"
                        disabled={action.disabled}
                        onClick={action.onClick}
                        className={`btn btn-xs ${action.primary ? "btn-primary" : "btn-secondary"}`}
                      >
                        {action.label}
                      </button>
                    ))}
                    <span className={`sync-status-pill is-${row.tone}`}>
                      <span className="sync-status-pill-dot" aria-hidden="true" />
                      {row.badgeLabel}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Layer 3: Recent Sync Activity */}
        <section
          ref={activitySectionRef}
          className="sync-section"
          aria-labelledby="sync-activity-heading"
          data-testid="sync-activity-section"
        >
          <div className="sync-section-head">
            <div className="sync-section-title-group">
              <SectionHeading id="sync-activity-heading" className="sync-section-title">
                最近同步记录
              </SectionHeading>
              <span className="sync-section-count">
                {visibleJobs.length > DEFAULT_VISIBLE_JOBS_LIMIT && !showAllJobs
                  ? `最近 ${DEFAULT_VISIBLE_JOBS_LIMIT} / 共 ${visibleJobs.length} 条`
                  : `${visibleJobs.length} 条`}
              </span>
            </div>
            <div className="sync-segmented" role="group" aria-label="同步记录筛选">
              <button
                type="button"
                className={`sync-segmented-btn${activityFilter === "all" ? " is-active" : ""}`}
                aria-pressed={activityFilter === "all"}
                onClick={() => {
                  setActivityFilter("all");
                  setShowAllJobs(false);
                }}
              >
                全部
              </button>
              <button
                type="button"
                className={`sync-segmented-btn${activityFilter === "failed" ? " is-active" : ""}`}
                aria-pressed={activityFilter === "failed"}
                onClick={() => {
                  setActivityFilter("failed");
                  setShowAllJobs(false);
                }}
              >
                仅异常{failedJobsCount > 0 ? ` (${failedJobsCount})` : ""}
              </button>
            </div>
          </div>

          <div className="sync-inset-group sync-activity-list">
            {!jobsLoaded ? (
              <div className="sync-activity-empty">正在加载同步记录…</div>
            ) : visibleJobs.length === 0 ? (
              <div className="sync-activity-empty">
                {activityFilter === "failed"
                  ? "近期没有异常的同步记录。"
                  : needsLoginPrimary
                    ? "暂无同步记录，请先点击上方「去登录」完成邮箱认证。"
                    : "暂无同步记录，点击上方「同步收件」即可开始首次同步。"}
              </div>
            ) : (
              <>
              {displayedJobs.map((job) => {
                const isExpanded = expandedJobId === job.id;
                const parsed = parseSyncLogSummary(job.log, job.status);
                const timeText = formatTimestamp(job.startedAt) ?? "—";
                const durationText = formatDuration(job.startedAt, job.finishedAt);

                return (
                  <div
                    key={job.id}
                    className={`sync-activity-item is-${job.status}${isExpanded ? " is-expanded" : ""}`}
                    data-testid={`sync-activity-item-${job.id}`}
                  >
                    <button
                      type="button"
                      className="sync-activity-row"
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedJobId(isExpanded ? null : job.id)}
                    >
                      <span
                        className={`sync-activity-dot is-${job.status}`}
                        aria-hidden="true"
                      />
                      <div className="sync-activity-main">
                        <div className="sync-activity-title-line">
                          <span className="sync-activity-title">{formatJobTitle(job.type)}</span>
                          <span className={`sync-activity-badge is-${job.status}`}>
                            {formatJobBadge(job.status)}
                          </span>
                        </div>
                        <p className="sync-activity-summary">{formatJobSummaryText(job)}</p>
                      </div>
                      <div className="sync-activity-meta">
                        <span className="sync-activity-time tabular-nums">{timeText}</span>
                        <span className="sync-activity-duration tabular-nums">{durationText}</span>
                      </div>
                      <StatusIcon
                        kind="chevron"
                        className={`sync-activity-chevron${isExpanded ? " is-open" : ""}`}
                      />
                    </button>

                    {isExpanded && (
                      <div className="sync-activity-drawer">
                        {parsed.hasStructured && (
                          <div className="sync-activity-metrics">
                            <div className="sync-activity-metric">
                              <span className="sync-activity-metric-label">新增</span>
                              <strong className="tabular-nums">{parsed.added}</strong>
                            </div>
                            <div className="sync-activity-metric">
                              <span className="sync-activity-metric-label">更新</span>
                              <strong className="tabular-nums">{parsed.updated}</strong>
                            </div>
                            <div className="sync-activity-metric">
                              <span className="sync-activity-metric-label">跳过</span>
                              <strong className="tabular-nums">{parsed.skipped}</strong>
                            </div>
                            <div
                              className={`sync-activity-metric${parsed.errors > 0 ? " is-error" : ""}`}
                            >
                              <span className="sync-activity-metric-label">错误</span>
                              <strong className="tabular-nums">{parsed.errors}</strong>
                            </div>
                          </div>
                        )}

                        <div className="sync-activity-readable-summary">
                          {formatJobReadableDetails(job).map((entry) => (
                            <div key={entry.label} className="sync-activity-readable-item">
                              <span className="sync-activity-readable-label">{entry.label}</span>
                              <span className="sync-activity-readable-value">{entry.value}</span>
                            </div>
                          ))}
                        </div>

                        <div className="sync-activity-log-bar">
                          <span className="sync-activity-log-label">任务 #{job.id} 详情</span>
                          <button
                            type="button"
                            className="btn btn-xs btn-secondary"
                            disabled={!job.log}
                            onClick={() => handleCopyJobLog(job)}
                          >
                            <StatusIcon kind="copy" />
                            {copiedJobId === job.id ? "已复制日志" : "复制日志"}
                          </button>
                        </div>

                        <details className="sync-activity-raw-log">
                          <summary>查看原始技术日志</summary>
                          <pre className="sync-log-viewer sync-activity-log">
                            {renderColorizedLog(job.log)}
                          </pre>
                        </details>
                      </div>
                    )}
                  </div>
                );
              })}
              {visibleJobs.length > DEFAULT_VISIBLE_JOBS_LIMIT && (
                <div className="sync-activity-more">
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost sync-activity-more-btn"
                    data-testid="sync-activity-toggle-more"
                    aria-expanded={showAllJobs}
                    onClick={() => setShowAllJobs((prev) => !prev)}
                  >
                    {showAllJobs
                      ? `收起至最近 ${DEFAULT_VISIBLE_JOBS_LIMIT} 条`
                      : `展开其余 ${visibleJobs.length - DEFAULT_VISIBLE_JOBS_LIMIT} 条历史记录`}
                  </button>
                </div>
              )}
              </>
            )}
          </div>
        </section>

        {/* Layer 4: Progressive Disclosure (Privacy & Technical Diagnostics) */}
        {status && (
          <section className="sync-section sync-disclosures" aria-label="隐私边界与技术诊断">
            {/* Disclosure 1: Data Storage & Privacy Boundary */}
            <div className="sync-disclosure-card" data-testid="privacy-disclosure">
              <button
                type="button"
                className="sync-disclosure-trigger"
                aria-expanded={privacyOpen}
                onClick={() => setPrivacyOpen((open) => !open)}
              >
                <div className="sync-disclosure-lead">
                  <StatusIcon kind="shield" className="sync-disclosure-icon" />
                  <div className="sync-disclosure-copy">
                    <span className="sync-disclosure-title">数据存储与隐私边界</span>
                    <span className="sync-disclosure-subtitle">
                      邮件正文与附件仅存于本地设备，外部联动按需披露
                    </span>
                  </div>
                </div>
                <StatusIcon
                  kind="chevron"
                  className={`sync-activity-chevron${privacyOpen ? " is-open" : ""}`}
                />
              </button>

              {privacyOpen && (
                <div className="sync-disclosure-body">
                  <div className="service-status-table-wrap">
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
                </div>
              )}
            </div>

            {/* Disclosure 2: Technical Diagnostics */}
            <div className="sync-disclosure-card" data-testid="diagnostics-disclosure">
              <button
                type="button"
                className="sync-disclosure-trigger"
                aria-expanded={diagnosticsOpen}
                onClick={() => setDiagnosticsOpen((open) => !open)}
              >
                <div className="sync-disclosure-lead">
                  <StatusIcon kind="terminal" className="sync-disclosure-icon" />
                  <div className="sync-disclosure-copy">
                    <span className="sync-disclosure-title">技术诊断与排障详情</span>
                    <span className="sync-disclosure-subtitle">
                      查看 {sortedComponents.length} 项底层组件状态、检测时间与诊断快照
                    </span>
                  </div>
                </div>
                <StatusIcon
                  kind="chevron"
                  className={`sync-activity-chevron${diagnosticsOpen ? " is-open" : ""}`}
                />
              </button>

              {diagnosticsOpen && (
                <div className="sync-disclosure-body">
                  <div className="sync-diag-toolbar">
                    <span className="sync-diag-summary">
                      健康 {summary?.healthyCount ?? 0} / {summary?.total ?? 0} 项
                      {summary && summary.issueCount > 0 ? ` · ${summary.issueCount} 项需关注` : ""}
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      onClick={handleCopyDiagnostics}
                    >
                      <StatusIcon kind="copy" />
                      {copiedDiag ? "已复制诊断信息" : "复制诊断信息"}
                    </button>
                  </div>

                  <div className="sync-diag-list">
                    {sortedComponents.map((comp) => {
                      const lastSuccess = formatTimestamp(comp.last_success_at);
                      const lastAttempt = formatTimestamp(comp.last_attempt_at);
                      const nextExpected = formatTimestamp(comp.next_expected_at);
                      return (
                        <div
                          key={comp.id}
                          className={`sync-diag-row is-${comp.state}`}
                          data-testid={`status-component-${comp.id}`}
                        >
                          <div className="sync-diag-row-main">
                            <div className="sync-diag-row-head">
                              <span className="sync-diag-name">{getComponentDisplayName(comp.id)}</span>
                              <code className="sync-diag-id">{comp.id}</code>
                              <span className={`service-status-badge is-${comp.state}`}>
                                {getComponentStateLabel(comp.state)}
                              </span>
                            </div>
                            <p className="sync-diag-message">{comp.message}</p>
                            {(lastSuccess || lastAttempt || nextExpected) && (
                              <div className="sync-diag-timestamps tabular-nums">
                                {lastSuccess && <span>上次成功：{lastSuccess}</span>}
                                {lastAttempt && <span>上次尝试：{lastAttempt}</span>}
                                {nextExpected && <span>下次预计：{nextExpected}</span>}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </section>
        )}
      </div>
    </section>
  );
}
