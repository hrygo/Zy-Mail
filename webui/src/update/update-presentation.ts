import { formatDisplayVersion } from "../version";

/**
 * One derivation for every surface that describes the update: the header badge and
 * the detail panel must never disagree about whether an update can continue.
 *
 * The taxonomy follows the 2026-11-21 UX design kit (`handoff/UPDATE-COPY.json`,
 * 18 user-facing states). It is a presentation classification, not a replacement
 * for the backend state machine: every fact here comes from `/api/update/status`.
 */

export type UpdatePresentationKind =
  | "local_loading"
  | "not_configured"
  | "not_checked"
  | "checking"
  | "up_to_date"
  | "available"
  | "preparing"
  | "installing"
  | "reconnecting"
  | "verifying"
  | "needs_user_action"
  | "failed_resumable"
  | "failed_not_resumable"
  | "fresh_check_required"
  | "migration_pending"
  | "needs_support"
  | "ready_to_refresh"
  | "check_failed";

export type UpdateTone = "neutral" | "info" | "success" | "warning" | "danger";

export type UpdateStage = "preparing" | "installing" | "verifying";

export type UpdateAction = {
  id: string;
  label: string;
  enabled: boolean;
  disabledReason?: string;
};

export type UpdatePresentation = {
  kind: UpdatePresentationKind;
  tone: UpdateTone;
  title: string;
  body: string;
  primary: UpdateAction | null;
  secondary: UpdateAction[];
  stage?: UpdateStage;
  reconnecting?: boolean;
  fileProgress?: { receivedBytes: number; totalBytes: number };
  /** True when starting this action would disturb unsaved work. */
  requiresWorkGuard: boolean;
};

export type UpdateApplyLike = {
  candidate_id: string;
  target_version: string;
  state: "running" | "ready" | "needs_user_action" | "failed";
  phase: string;
  message: string;
  resume_available: boolean;
  error_code: string | null;
  job_id?: string | null;
  migration_handoff?: { status: "pending" | "completed" | "superseded" } | null;
  download?: { received_bytes: number; total_bytes: number };
  next_actions?: Array<{ code: string }>;
};

export type UpdateStatusLike = {
  status: "not_configured" | "up_to_date" | "available" | "check_failed";
  current_version: string | null;
  candidate: { candidate_id: string; version: string } | null;
  previous_candidate: { candidate_id: string; version: string } | null;
  last_success_at: string | null;
  error: { code: string } | null;
  apply?: UpdateApplyLike | null;
};

export type UpdatePresentationInput = {
  status: UpdateStatusLike | null;
  /** A manual check request is in flight. */
  checking?: boolean;
  /** The shell already knows an install job is running. */
  running?: boolean;
  reconnecting?: boolean;
  reconnectDelayed?: boolean;
  /** The last verified candidate no longer matches the current source or target. */
  needsFreshCheck?: boolean;
  /** Set once the resident service reports the new version as the running one. */
  verifiedVersion?: string | null;
  composing?: boolean;
  actionError?: string | null;
  /** Handoff codes this build can explain in-place; anything else needs support. */
  knownHandoffCodes?: ReadonlySet<string>;
  /** The update needs a fresh mailbox session before it can continue. */
  loginRequiredCode?: string;
};

const candidateIdPattern = /^[a-f0-9]{64}$/u;
const freshCheckCodes = new Set(["UPDATE_TARGET_CHANGED", "UPDATE_SOURCE_CHANGED"]);

const STAGE_TITLE: Record<UpdateStage, string> = {
  preparing: "正在下载与校验",
  installing: "正在安装与重启",
  verifying: "正在核验新版",
};

const STAGE_BODY: Record<UpdateStage, string> = {
  preparing: "正在校验下载文件的签名与完整性。",
  installing: "工作台会短暂重启，完成后再继续。",
  verifying: "正在核对新版本是否已接管本机服务。",
};

function stageOf(phase: string | undefined): UpdateStage {
  if (phase === "installing" || phase === "restarting") return "installing";
  if (phase === "verifying") return "verifying";
  return "preparing";
}

function targetLabel(version: string | null | undefined): string {
  return formatDisplayVersion(version ?? undefined) ?? "目标版本";
}

function fileProgress(apply: UpdateApplyLike | null | undefined): UpdatePresentation["fileProgress"] {
  const download = apply?.download;
  if (!download || !Number.isFinite(download.received_bytes) || !Number.isFinite(download.total_bytes)) return undefined;
  if (download.total_bytes <= 0) return undefined;
  return { receivedBytes: download.received_bytes, totalBytes: download.total_bytes };
}

/**
 * Derive the single user-facing presentation. Ordered by the design's priority so a
 * running job or a pending migration can never be described as "ready to refresh".
 */
export function deriveUpdatePresentation(input: UpdatePresentationInput): UpdatePresentation {
  const { status } = input;
  const apply = status?.apply ?? null;
  const known = input.knownHandoffCodes ?? new Set<string>();
  const loginCode = input.loginRequiredCode ?? "COMPLETE_2FA";
  // A recovery_required phase wins over the running flag: the job is parked, not working.
  const running = (Boolean(input.running) || apply?.state === "running") && apply?.phase !== "recovery_required";
  const migrationPending = apply?.migration_handoff?.status === "pending";
  const recovery = apply?.phase === "recovery_required";
  const handoffCodes = new Set(apply?.next_actions?.map((action) => action.code) ?? []);
  if (apply?.state === "needs_user_action" && apply.error_code === loginCode) handoffCodes.add(loginCode);
  const handoff = apply?.state === "needs_user_action";
  const unexplainedHandoff = handoff && [...handoffCodes].some((code) => code !== loginCode && !known.has(code));
  const needsSupport = recovery || (handoff && (!apply?.resume_available || !handoffCodes.size || unexplainedHandoff));
  const freshCheck = Boolean(input.needsFreshCheck)
    || freshCheckCodes.has(apply?.error_code ?? "")
    || freshCheckCodes.has(status?.error?.code ?? "");
  const ready = !running && !migrationPending && Boolean(input.verifiedVersion);
  const candidate = status?.candidate ?? null;
  const canStart = status?.status === "available" && !freshCheck && Boolean(candidate)
    && candidateIdPattern.test(candidate?.candidate_id ?? "")
    && apply?.phase !== "recovery_required"
    && apply?.state !== "needs_user_action"
    && !running && !ready && !migrationPending;
  // A re-check must not hide an update the user can already act on.
  const checkRunning = Boolean(input.checking) && !canStart;
  const canResume = Boolean(apply?.resume_available) && !running && !ready && !migrationPending
    && !needsSupport && !freshCheck
    && (apply?.state === "needs_user_action" || apply?.state === "failed")
    && candidateIdPattern.test(apply?.candidate_id ?? "");
  const guard = !input.composing;

  if (running) {
    const stage = stageOf(apply?.phase);
    const reconnectDelayed = Boolean(input.reconnectDelayed);
    const isReconnecting = Boolean(input.reconnecting) || reconnectDelayed;
    if (reconnectDelayed) {
      return {
        kind: "reconnecting",
        tone: "info",
        title: "正在重连工作台",
        body: "安装会短暂重启本机服务，恢复后会自动继续。",
        primary: { id: "reconnect", label: "立即重连", enabled: true },
        secondary: [],
        stage,
        reconnecting: true,
        requiresWorkGuard: false,
      };
    }
    return {
      kind: stage,
      tone: "info",
      title: STAGE_TITLE[stage],
      body: STAGE_BODY[stage],
      primary: { id: "background", label: "在后台继续", enabled: true },
      secondary: [],
      stage,
      reconnecting: isReconnecting || undefined,
      fileProgress: stage === "preparing" && !isReconnecting ? fileProgress(apply) : undefined,
      requiresWorkGuard: false,
    };
  }

  if (migrationPending) {
    return {
      kind: "migration_pending",
      tone: "warning",
      title: "新版本已准备，等待数据迁移",
      body: "目标版本已安装到独立运行时，旧版本和旧数据仍在运行。请把迁移提示词交给本机 Agent 完成准备、对账与受控切换。",
      primary: { id: "copy-migration", label: "复制迁移交接", enabled: true },
      secondary: [
        { id: "migration-details", label: "查看交接详情", enabled: true },
        { id: "later", label: "稍后处理", enabled: true },
      ],
      requiresWorkGuard: false,
    };
  }

  if (needsSupport) {
    return {
      kind: "needs_support",
      tone: "danger",
      title: "更新需要协助恢复",
      body: "本次作业无法自动继续。请联系部署方核对更新状态，并保留作业编号与错误代码。",
      primary: { id: "copy-diagnostics", label: "复制诊断摘要", enabled: true },
      secondary: [
        { id: "diagnostics", label: "查看诊断信息", enabled: true },
        { id: "close", label: "关闭", enabled: true },
      ],
      requiresWorkGuard: false,
    };
  }

  if (freshCheck) {
    return {
      kind: "fresh_check_required",
      tone: "warning",
      title: "更新信息已变化",
      body: "发布版本或本机安装已变化，请重新检查后再决定是否更新。",
      primary: { id: "check", label: "重新检查", enabled: true },
      secondary: [
        { id: "previous-notes", label: "查看上次确认的说明", enabled: Boolean(status?.previous_candidate) },
        { id: "close", label: "关闭", enabled: true },
      ],
      requiresWorkGuard: false,
    };
  }

  if (handoff) {
    return {
      kind: "needs_user_action",
      tone: "warning",
      title: "完成一步后继续更新",
      body: apply?.message || "本次更新需要你先完成一步本机操作。",
      primary: {
        id: "resume",
        label: handoffCodes.has(loginCode) ? "完成邮箱登录" : "查看操作步骤",
        enabled: canResume,
        disabledReason: canResume ? undefined : "当前作业无法直接继续，请按提示完成操作。",
      },
      secondary: [{ id: "later", label: "稍后处理", enabled: true }],
      requiresWorkGuard: guard,
    };
  }

  if (apply?.state === "failed" && apply.resume_available) {
    return {
      kind: "failed_resumable",
      tone: "warning",
      title: "更新尚未完成",
      body: "已保留原更新作业，可以继续对原候选重试；不会改用新的版本或目标。",
      primary: { id: "resume", label: "继续更新", enabled: canResume, disabledReason: canResume ? undefined : "当前作业无法直接继续。" },
      secondary: [
        { id: "diagnostics", label: "查看诊断信息", enabled: true },
        { id: "later", label: "稍后处理", enabled: true },
      ],
      requiresWorkGuard: guard,
    };
  }

  if (apply?.state === "failed") {
    return {
      kind: "failed_not_resumable",
      tone: "warning",
      title: "更新未完成",
      body: "本次安装没有完成，且原作业不能直接续跑。请先重新检查更新，再决定下一步。",
      primary: { id: "check", label: "重新检查更新", enabled: true },
      secondary: [
        { id: "copy-diagnostics", label: "复制诊断摘要", enabled: true },
        { id: "close", label: "关闭", enabled: true },
      ],
      requiresWorkGuard: false,
    };
  }

  if (ready) {
    return {
      kind: "ready_to_refresh",
      tone: "success",
      title: `${targetLabel(input.verifiedVersion)} 已就绪`,
      body: input.composing
        ? "新版服务已通过检查。请完成当前邮件后再刷新工作台。"
        : "新版服务已通过检查。刷新工作台后即可使用新版界面。",
      primary: { id: "reload", label: "刷新工作台", enabled: !input.composing },
      secondary: [{ id: "later", label: "稍后刷新", enabled: true }],
      requiresWorkGuard: Boolean(input.composing),
    };
  }

  if (!status) {
    return {
      kind: "local_loading",
      tone: "neutral",
      title: "正在读取更新状态",
      body: "正在读取本机的软件更新信息。",
      primary: null,
      secondary: [{ id: "close", label: "关闭", enabled: true }],
      requiresWorkGuard: false,
    };
  }

  if (status.status === "not_configured") {
    return {
      kind: "not_configured",
      tone: "neutral",
      title: "在线更新尚未启用",
      body: "此设备尚未接入受管更新渠道。请查看组织提供的安装与更新说明。",
      primary: { id: "setup-guide", label: "查看接入说明", enabled: false, disabledReason: "当前版本未提供可用的接入说明入口。" },
      secondary: [{ id: "close", label: "返回工作台", enabled: true }],
      requiresWorkGuard: false,
    };
  }

  if (checkRunning) {
    return {
      kind: "checking",
      tone: "info",
      title: "正在检查更新",
      body: "正在向更新源查询当前渠道的最新版本。",
      primary: { id: "check", label: "检查中…", enabled: false, disabledReason: "检查正在进行。" },
      secondary: [{ id: "background", label: "在后台查看结果", enabled: true }],
      requiresWorkGuard: false,
    };
  }

  if (status.error?.code === "UPDATE_CHECK_NOT_RUN") {
    return {
      kind: "not_checked",
      tone: "neutral",
      title: "尚未检查更新",
      body: "工作台会自动检查，也可以现在手动检查。",
      primary: { id: "check", label: "检查更新", enabled: true },
      secondary: [{ id: "close", label: "关闭", enabled: true }],
      requiresWorkGuard: false,
    };
  }

  if (status.status === "check_failed") {
    return {
      kind: "check_failed",
      tone: "warning",
      title: "暂时无法检查更新",
      body: "当前版本可以继续使用。网络恢复后可重试检查。",
      primary: { id: "check", label: "重试检查", enabled: true },
      secondary: [{ id: "close", label: "关闭", enabled: true }],
      requiresWorkGuard: false,
    };
  }

  if (canStart) {
    return {
      kind: "available",
      tone: "info",
      title: `${targetLabel(candidate?.version)} 可更新`,
      body: "安装会短暂重启本地工作台，服务恢复后会自动核验新版。",
      primary: { id: "apply", label: "开始更新", enabled: true },
      secondary: [
        { id: "later", label: "暂不更新", enabled: true },
        { id: "notes", label: "查看完整说明", enabled: Boolean(status.candidate) },
      ],
      requiresWorkGuard: guard,
    };
  }

  return {
    kind: "up_to_date",
    tone: "success",
    title: "当前渠道暂无可用更新",
    body: "本机版本与该渠道的最新发布一致。",
    primary: { id: "check", label: "检查更新", enabled: true },
    secondary: [{ id: "close", label: "返回工作台", enabled: true }],
    requiresWorkGuard: false,
  };
}

/** The header badge vocabulary; the detail panel uses the full taxonomy. */
export type UpdateBadgeKind = "checking" | "available" | "running" | "resumable" | "ready" | "unavailable" | "migration" | "needs_support";

const BADGE_KIND: Partial<Record<UpdatePresentationKind, UpdateBadgeKind>> = {
  checking: "checking",
  preparing: "running",
  installing: "running",
  verifying: "running",
  reconnecting: "running",
  migration_pending: "migration",
  needs_support: "needs_support",
  needs_user_action: "resumable",
  failed_resumable: "resumable",
  failed_not_resumable: "unavailable",
  fresh_check_required: "unavailable",
  check_failed: "unavailable",
  ready_to_refresh: "ready",
  available: "available",
};

/**
 * The header entry is the same derivation as the detail, so it cannot promise a
 * continuation the detail has already refused.
 */
export function updateBadgeKind(presentation: UpdatePresentation): UpdateBadgeKind | null {
  return BADGE_KIND[presentation.kind] ?? null;
}

/** Progress percentage shown inline on the header trigger during download/verification preparation. */
export function updateBadgeProgressPercent(presentation: UpdatePresentation): number | undefined {
  if (presentation.kind !== "preparing" || !presentation.fileProgress) return undefined;
  const { receivedBytes, totalBytes } = presentation.fileProgress;
  if (!Number.isFinite(receivedBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) return undefined;
  return Math.min(100, Math.max(0, Math.round((receivedBytes / totalBytes) * 100)));
}

/** Concise visible status label for the header version capsule derived from the single presentation. */
export function updateBadgeStatusLabel(presentation: UpdatePresentation): string | null {
  if (presentation.reconnecting) return "重连中";
  switch (presentation.kind) {
    case "checking":
      return "检查中";
    case "available":
      return "有新版";
    case "preparing": {
      const percent = updateBadgeProgressPercent(presentation);
      return percent !== undefined ? `下载 ${percent}%` : "下载中";
    }
    case "installing":
      return "安装中";
    case "verifying":
      return "核验中";
    case "reconnecting":
      return "重连中";
    case "ready_to_refresh":
      return "待刷新";
    case "needs_user_action":
    case "failed_resumable":
      return "待继续";
    case "migration_pending":
      return "待迁移";
    case "needs_support":
      return "需协助";
    case "check_failed":
    case "fresh_check_required":
    case "failed_not_resumable":
      return "待检查";
    default:
      return null;
  }
}

/** Version to show next to the badge, from facts the presentation already proved. */
export function updateBadgeVersion(presentation: UpdatePresentation, facts: {
  applyTarget?: string | null;
  candidate?: string | null;
  verified?: string | null;
}): string | null {
  switch (presentation.kind) {
    case "preparing":
    case "installing":
    case "verifying":
    case "reconnecting":
    case "migration_pending":
    case "needs_user_action":
    case "failed_resumable":
      return facts.applyTarget ?? facts.candidate ?? null;
    case "ready_to_refresh":
      return facts.verified ?? null;
    case "available":
      return facts.candidate ?? null;
    default:
      return null;
  }
}
