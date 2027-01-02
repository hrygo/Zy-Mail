import { existsSync, readFileSync } from "node:fs";
import { paths } from "../../../paths.js";
import { config } from "../../../config.js";
import { getSearchIndexStatus, getWebuiSyncState } from "../../../db/index.js";
import { readSchemaState } from "../../../db/schema-v2.js";
import { TOKENIZER_VERSION } from "../../../knowledge/tokenizer.js";
import { isCoremailSessionRejection } from "../../../auth/session-health.js";

const DATA_FLOWS = [
  {
    category: "邮件头",
    local_storage: true,
    agent_processing: true,
    feishu_dispatch: "摘要按需",
    obsidian_write: "摘要按需",
  },
  {
    category: "纯文本正文",
    local_storage: true,
    agent_processing: "日报/巡逻时",
    feishu_dispatch: "默认不直接发送原文",
    obsidian_write: "仅分析结果",
  },
  {
    category: "附件二进制",
    local_storage: true,
    agent_processing: "默认不直接上传",
    feishu_dispatch: "否",
    obsidian_write: "否",
  },
  {
    category: "附件解析摘要",
    local_storage: true,
    agent_processing: "分析需要时",
    feishu_dispatch: "摘要按需",
    obsidian_write: "分析结果按需",
  },
  {
    category: "用户纠错与处置",
    local_storage: true,
    agent_processing: "规则建议时",
    feishu_dispatch: "否",
    obsidian_write: "否",
  },
];

const SYNC_STALE_GRACE_MS = 5 * 60 * 1000;
// When a row predates next_run_at bookkeeping we still have last_success_at.
// Inbound runs every 2 minutes and outbound every 5, so 15 minutes without a
// success is stale even when no next_run_at was ever recorded.
const SYNC_STALE_FALLBACK_MS = 15 * 60 * 1000;
const SESSION_FRESH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const NON_CRITICAL_COMPONENTS = new Set(["automation.agent", "pipeline.daily"]);

const AGENT_PROVIDER_ORDER = Object.freeze([
  "workbuddy",
  "codex",
  "claude",
  "antigravity",
  "opencode",
]);
const AGENT_PROVIDER_SET = new Set(AGENT_PROVIDER_ORDER);
const AGENT_RUN_STATUS_KEYS = Object.freeze([
  "running",
  "waiting_permission",
  "completed",
  "failed",
  "cancelled",
]);
const AGENT_ERROR_CODE_RE = /^[A-Z0-9_]{1,64}$/;
const RECOVERABLE_AGENT_ERROR_CODES = new Set([
  "AGENT_AUTH_REQUIRED",
  "AGENT_OUTDATED_BINARY",
  "AGENT_NOT_INSTALLED",
  "CLI_WRAPPER_NOT_READY",
  "CUSTOM_BINARY_INVALID",
  "SKILL_INSTALL_FAILED",
  "PROVIDER_NOT_ENABLED",
]);
const FATAL_AGENT_ERROR_CODES = new Set([
  "AGENT_RUNTIME_STORAGE_ERROR",
  "AGENT_STORAGE_CORRUPT",
  "AGENT_RUNTIME_STORAGE_MISSING",
]);

function emptyAgentTotalsByStatus() {
  return {
    running: 0,
    waiting_permission: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };
}

function normalizeNonNegativeInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.floor(num);
}

function sanitizeErrorCode(code) {
  if (typeof code !== "string") return null;
  const trimmed = code.trim();
  return AGENT_ERROR_CODE_RE.test(trimmed) ? trimmed : null;
}

function sanitizeAgentRuntimeSummary(raw) {
  const totals = emptyAgentTotalsByStatus();
  if (raw?.totals_by_status && typeof raw.totals_by_status === "object") {
    for (const key of AGENT_RUN_STATUS_KEYS) {
      totals[key] = normalizeNonNegativeInt(raw.totals_by_status[key]);
    }
  }
  const enabledProviders = Array.isArray(raw?.enabled_providers)
    ? [...new Set(raw.enabled_providers.filter((id) => AGENT_PROVIDER_SET.has(id)))]
      .sort((a, b) => AGENT_PROVIDER_ORDER.indexOf(a) - AGENT_PROVIDER_ORDER.indexOf(b))
    : [];
  const defaultProviderId = AGENT_PROVIDER_SET.has(raw?.default_provider_id)
    ? raw.default_provider_id
    : null;
  return {
    default_provider_id: defaultProviderId,
    enabled_providers: enabledProviders,
    active_runs: normalizeNonNegativeInt(raw?.active_runs),
    warm_workers: normalizeNonNegativeInt(raw?.warm_workers),
    totals_by_status: totals,
    last_error_code: sanitizeErrorCode(raw?.last_error_code),
  };
}

function buildFallbackAgentRuntimeSummary(db, schemaState) {
  const empty = sanitizeAgentRuntimeSummary(null);
  if (!db) {
    return { summary: empty, initError: null };
  }
  const hasConnections = workspaceTableExists(db, "agent_connections");
  const hasRuns = workspaceTableExists(db, "agent_runs");
  if (!hasConnections || !hasRuns) {
    return {
      summary: empty,
      initError: schemaState?.state === "v2" ? "AGENT_RUNTIME_STORAGE_MISSING" : null,
    };
  }
  try {
    const totals = emptyAgentTotalsByStatus();
    const statusRows = db.prepare(
      "SELECT status, COUNT(*) AS cnt FROM agent_runs GROUP BY status",
    ).all();
    for (const row of statusRows) {
      if (Object.hasOwn(totals, row.status)) {
        totals[row.status] = normalizeNonNegativeInt(row.cnt);
      }
    }
    const lastErrorRow = db.prepare(`
      SELECT error_code
      FROM agent_runs
      WHERE status = 'failed' AND error_code IS NOT NULL
      ORDER BY updated_at DESC, run_id DESC
      LIMIT 1
    `).get();
    const connectionRows = db.prepare(
      "SELECT provider_id, is_default FROM agent_connections WHERE enabled = 1",
    ).all();
    const enabledProviders = connectionRows
      .map((row) => row.provider_id)
      .filter((id) => AGENT_PROVIDER_SET.has(id))
      .sort((a, b) => AGENT_PROVIDER_ORDER.indexOf(a) - AGENT_PROVIDER_ORDER.indexOf(b));
    const defaultRow = connectionRows.find((row) => row.is_default === 1 && AGENT_PROVIDER_SET.has(row.provider_id));
    return {
      summary: sanitizeAgentRuntimeSummary({
        default_provider_id: defaultRow?.provider_id ?? null,
        enabled_providers: enabledProviders,
        active_runs: totals.running + totals.waiting_permission,
        warm_workers: 0,
        totals_by_status: totals,
        last_error_code: lastErrorRow?.error_code ?? null,
      }),
      initError: null,
    };
  } catch (err) {
    return {
      summary: empty,
      initError: sanitizeErrorCode(err?.code) || "AGENT_RUNTIME_STORAGE_ERROR",
    };
  }
}

function cstDateFromMs(ms) {
  return Number.isFinite(ms) ? new Date(ms + 8 * 3600000).toISOString().slice(0, 10) : null;
}

function dateFromDailyRun(runId, fallbackTimestamp) {
  const match = String(runId ?? "").match(/(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const ms = Date.parse(String(fallbackTimestamp ?? ""));
  return cstDateFromMs(ms);
}

function resolveLatestDailyCompletion(db, deployStatePath) {
  const candidates = [];

  if (workspaceTableExists(db, "daily_reports")) {
    try {
      const row = db.prepare(`
        SELECT run_id, report_date, COALESCE(delivered_at, generated_at, created_at) AS completed_at
        FROM daily_reports
        ORDER BY report_date DESC, batch_seq DESC, completed_at DESC
        LIMIT 1
      `).get();
      if (row?.report_date || row?.completed_at) {
        candidates.push({
          date: row.report_date || dateFromDailyRun(row.run_id, row.completed_at),
          completedAt: row.completed_at || null,
        });
      }
    } catch { /* fallback to other sources */ }
  }

  if (workspaceTableExists(db, "pipeline_runs")) {
    try {
      const row = db.prepare(`
        SELECT run_id, completed_at, created_at
        FROM pipeline_runs
        WHERE pipeline = 'daily' AND status = 'completed'
        ORDER BY COALESCE(completed_at, created_at) DESC
        LIMIT 1
      `).get();
      if (row) {
        const completedAt = row.completed_at || row.created_at || null;
        candidates.push({
          date: dateFromDailyRun(row.run_id, completedAt),
          completedAt,
        });
      }
    } catch { /* fallback to other sources */ }
  }

  if (deployStatePath && existsSync(deployStatePath)) {
    try {
      const deployData = JSON.parse(readFileSync(deployStatePath, "utf-8"));
      const legacy = latestDeployCompletion(deployData);
      if (legacy) {
        candidates.push({
          date: legacy.date || cstDateFromMs(Date.parse(String(legacy.completedAt ?? ""))),
          completedAt: legacy.completedAt || null,
        });
      }
    } catch { /* ignore unreadable legacy state */ }
  }

  if (candidates.length === 0) return null;
  candidates.sort((left, right) => {
    if (left.date && right.date && left.date !== right.date) {
      return right.date.localeCompare(left.date);
    }
    const rightMs = Date.parse(String(right.completedAt ?? ""));
    const leftMs = Date.parse(String(left.completedAt ?? ""));
    if (Number.isFinite(rightMs) && Number.isFinite(leftMs) && rightMs !== leftMs) {
      return rightMs - leftMs;
    }
    return 0;
  });
  return candidates[0];
}

function isSyncOverdue(row, nowMillis) {
  const nextRun = Date.parse(row?.next_run_at ?? "");
  if (Number.isFinite(nextRun)) return nextRun + SYNC_STALE_GRACE_MS < nowMillis;
  const lastSuccess = Date.parse(row?.last_success_at ?? "");
  if (!Number.isFinite(lastSuccess)) return false;
  return lastSuccess + SYNC_STALE_FALLBACK_MS < nowMillis;
}

function newestTimestampMs(...rawValues) {
  const parsed = rawValues
    .map((value) => Date.parse(String(value ?? "")))
    .filter((value) => Number.isFinite(value));
  return parsed.length > 0 ? Math.max(...parsed) : null;
}

function workspaceTableExists(db, table) {
  if (!db) return false;
  try {
    return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  } catch {
    return false;
  }
}

export function latestDeployCompletion(deployData) {
  const legacyCompletedAt = deployData?.deployed_at || deployData?.last_run || null;
  if (legacyCompletedAt) return { date: deployData.date || null, completedAt: legacyCompletedAt };

  const completed = Object.entries(deployData || {})
    .filter(([, value]) => value && typeof value === "object" && value.status === "done" && value.completed_at)
    .map(([date, value]) => ({ date, completedAt: value.completed_at }));
  completed.sort((left, right) => {
    const timeDifference = Date.parse(right.completedAt) - Date.parse(left.completedAt);
    return Number.isFinite(timeDifference) && timeDifference !== 0
      ? timeDifference
      : right.date.localeCompare(left.date);
  });
  return completed[0] || null;
}

/** Read local evidence of Coremail session health for both WebUI status surfaces. */
export function getCoremailSessionStatus(syncStates, { nowMs = Date.now(), sessionPath = paths.session } = {}) {
  const { session, inbound, outbound } = syncStates;
  let state = "needs_action";
  let message = "尚未保存任何 Coremail Session，需要登录";
  let action = "login";
  let lastSuccess = session?.last_success_at || null;
  let savedSession;
  if (existsSync(sessionPath)) {
    try {
      savedSession = JSON.parse(readFileSync(sessionPath, "utf-8"));
      message = "Session 文件凭据不完整，需要登录";
    } catch {
      message = "本地 Session 文件损坏";
    }
  }

  if (savedSession?.sid && savedSession?.cookieString) {
    const latestProofMs = newestTimestampMs(
      lastSuccess, savedSession.savedAt, inbound?.last_success_at, outbound?.last_success_at,
    );
    const recentProof = latestProofMs !== null && nowMs - latestProofMs <= SESSION_FRESH_MAX_AGE_MS;
    const lastAttemptMs = newestTimestampMs(session?.last_attempt_at);
    const supersededFailure = recentProof && (lastAttemptMs === null || latestProofMs > lastAttemptMs);
    action = null;

    if ((session?.consecutive_failures ?? 0) > 0 && !supersededFailure) {
      const error = session.last_error;
      if (error === "interactive-required") {
        state = "needs_action";
        message = "Coremail Session 无法静默续期，需要重新登录";
        action = "login";
      } else if (error === "refresh-failed" || error === "refresh-invalid" || isCoremailSessionRejection(error)) {
        state = "needs_action";
        message = "Coremail Session 刷新失败，需要重新登录";
        action = "login";
      } else {
        state = "failed";
        message = "暂时无法验证 Coremail 连接，后台将重试";
      }
    } else if (recentProof) {
      state = "healthy";
      message = "Coremail Session 已验证有效";
      lastSuccess = new Date(latestProofMs).toISOString();
    } else if (latestProofMs !== null) {
      state = "stale";
      message = "Coremail Session 维护记录已超过 24 小时";
    } else {
      state = "unknown";
      message = "Session 凭据已保存，尚无可验证心跳记录";
    }
  }

  return {
    id: "coremail.session",
    state,
    last_attempt_at: session?.last_attempt_at || lastSuccess,
    last_success_at: lastSuccess,
    next_expected_at: session?.next_run_at || null,
    message,
    action,
  };
}

/**
 * Computes component status and overall system health without network side effects.
 *
 * @param {object} options
 * @param {import("../../../db/driver.js").Database} options.db
 * @param {() => Date} [options.now]
 * @param {string} [options.deployStatePath]
 * @param {string} [options.sessionPath]
 * @param {boolean} [options.probeSearch]
 * @param {object | null} [options.agentRuntimeSummary]
 * @param {Array<object> | null} [options.agentRuntimeProviders]
 * @param {string | null} [options.agentRuntimeInitError]
 * @returns {object}
 */
export function getSystemStatus({
  db,
  now = () => new Date(),
  deployStatePath = paths.deployState,
  sessionPath = paths.session,
  probeSearch = true,
  agentRuntimeSummary = null,
  agentRuntimeProviders = null,
  agentRuntimeInitError = null,
} = {}) {
  const syncStates = db ? getWebuiSyncState(db) : {};
  const components = [];
  const currentDate = now();
  const currentMillis = currentDate.getTime();
  const currentIso = currentDate.toISOString();

  // 1. Local service & database
  components.push({
    id: "service.local",
    state: "healthy",
    last_attempt_at: currentIso,
    last_success_at: currentIso,
    next_expected_at: null,
    message: "本地 WebUI 服务与数据库连接正常",
    action: null,
  });

  components.push(getCoremailSessionStatus(syncStates, { nowMs: currentMillis, sessionPath }));
  const inboundRow = syncStates.inbound;
  const outboundRow = syncStates.outbound;

  // 3. Inbound sync
  let inboundState = "unknown";
  let inboundMsg = "暂无收件同步记录";
  if (inboundRow) {
    if ((inboundRow.consecutive_failures ?? 0) > 0) {
      inboundState = "failed";
      inboundMsg = inboundRow.last_error || "最近一次收件同步异常";
    } else if (inboundRow.last_success_at && isSyncOverdue(inboundRow, currentMillis)) {
      inboundState = "stale";
      inboundMsg = "收件增量同步已超过计划时间";
    } else if (inboundRow.last_success_at) {
      inboundState = "healthy";
      inboundMsg = "收件增量同步正常";
    }
  }
  components.push({
    id: "sync.inbound",
    state: inboundState,
    last_attempt_at: inboundRow?.last_attempt_at || null,
    last_success_at: inboundRow?.last_success_at || null,
    next_expected_at: inboundRow?.next_run_at || null,
    message: inboundMsg,
    action: ["failed", "stale"].includes(inboundState) ? "retry_inbound" : null,
  });

  // 4. Outbound sync
  let outboundState = "unknown";
  let outboundMsg = "暂无发件同步记录";
  if (outboundRow) {
    if ((outboundRow.consecutive_failures ?? 0) > 0) {
      outboundState = "failed";
      outboundMsg = outboundRow.last_error || "最近一次发件同步异常";
    } else if (outboundRow.last_success_at && isSyncOverdue(outboundRow, currentMillis)) {
      outboundState = "stale";
      outboundMsg = "发件增量同步已超过计划时间";
    } else if (outboundRow.last_success_at) {
      outboundState = "healthy";
      outboundMsg = "发件增量同步正常";
    }
  }
  components.push({
    id: "sync.outbound",
    state: outboundState,
    last_attempt_at: outboundRow?.last_attempt_at || null,
    last_success_at: outboundRow?.last_success_at || null,
    next_expected_at: outboundRow?.next_run_at || null,
    message: outboundMsg,
    action: ["failed", "stale"].includes(outboundState) ? "retry_outbound" : null,
  });

  // 5. Daily pipeline (merge daily_reports, completed pipeline_runs, and legacy deploy-state.json)
  const latestDailyRun = workspaceTableExists(db, "pipeline_runs")
    ? db.prepare(`
        SELECT run_id, status, created_at, completed_at
        FROM pipeline_runs
        WHERE pipeline = 'daily'
        ORDER BY created_at DESC
        LIMIT 1
      `).get()
    : null;
  const completion = resolveLatestDailyCompletion(db, deployStatePath);
  const lastDeployedAt = completion?.completedAt || null;
  const completionDate = completion?.date || null;
  let dailyState = "not_started";
  let dailyMsg = "暂无日报运行记录（由外部 Agent 调度）";
  if (completion) {
    const cstToday = cstDateFromMs(currentMillis);
    const isToday = completionDate === cstToday;
    dailyState = "healthy";
    dailyMsg = completionDate
      ? (isToday ? `${completionDate} 日报部署完成` : `最近日报完成于 ${completionDate}（由外部 Agent 调度）`)
      : "最近日报部署正常";
  }
  const latestRunIsNewer = Boolean(
    latestDailyRun
    && (!lastDeployedAt || Date.parse(String(latestDailyRun.created_at || "")) > Date.parse(String(lastDeployedAt))),
  );
  if (latestDailyRun && ["failed", "blocked"].includes(latestDailyRun.status) && latestRunIsNewer) {
    dailyState = "failed";
    dailyMsg = `最近日报运行（${latestDailyRun.run_id}）状态异常：${latestDailyRun.status}`;
  } else if (latestDailyRun && latestDailyRun.status !== "completed" && latestRunIsNewer) {
    dailyState = "unknown";
    dailyMsg = `存在未完成日报运行（${latestDailyRun.run_id}，状态 ${latestDailyRun.status}）`;
  }
  components.push({
    id: "pipeline.daily",
    state: dailyState,
    last_attempt_at: latestDailyRun?.completed_at || latestDailyRun?.created_at || lastDeployedAt,
    last_success_at: lastDeployedAt,
    next_expected_at: null,
    message: dailyMsg,
    action: null,
  });

  // 6. Local search index. This is a rebuildable accelerator; LIKE remains
  // available while it is missing, building, degraded, or failed.
  const searchIndex = getSearchIndexStatus(db, { probe: probeSearch });
  const searchIndexState = searchIndex.ready
    ? "healthy"
    : searchIndex.status === "disabled"
      ? "disabled"
      : searchIndex.status === "failed"
        ? "failed"
        : searchIndex.status === "degraded"
          ? "unknown"
          : "stale";
  const searchIndexMessage = searchIndex.ready
    ? "邮件全文索引已就绪"
    : searchIndex.status === "disabled"
      ? "全文索引已禁用，当前使用 LIKE 搜索"
      : searchIndex.status === "building"
        ? "全文索引正在后台构建，当前使用 LIKE 搜索"
        : searchIndex.status === "failed"
          ? "全文索引构建失败，当前使用 LIKE 搜索"
          : "全文索引尚未就绪，当前使用 LIKE 搜索";
  components.push({
    id: "search.index",
    state: searchIndexState,
    last_attempt_at: searchIndex.startedAt,
    last_success_at: searchIndex.completedAt,
    next_expected_at: null,
    message: searchIndexMessage,
    action: null,
  });

  // 7. Feishu integration
  const hasFeishu = config.has("feishu");
  components.push({
    id: "integration.feishu",
    state: hasFeishu ? "healthy" : "disabled",
    last_attempt_at: null,
    last_success_at: null,
    next_expected_at: null,
    message: hasFeishu ? "飞书通知已配置" : "未配置飞书通知 (可选)",
    action: null,
  });

  // 8. Obsidian integration
  const hasObsidian = config.has("obsidian");
  const dailyDigestEnabled = config.dailyDigestEnabled;
  components.push({
    id: "integration.obsidian",
    state: hasObsidian ? "healthy" : "disabled",
    last_attempt_at: null,
    last_success_at: null,
    next_expected_at: null,
    message: !hasObsidian
      ? "未配置 Obsidian Vault (可选)"
      : dailyDigestEnabled
        ? "Obsidian Vault 已配置，日报产出邮件摘要笔记"
        : "Obsidian Vault 已配置，日报不产出笔记 (daily_digest=false)",
    action: null,
  });

  const schemaState = readSchemaState(db);

  // 9. Agent automation (strictly mapped to the closed 7-state union)
  let agentRuntime;
  let effectiveAgentInitError = sanitizeErrorCode(agentRuntimeInitError)
    || (agentRuntimeInitError ? "AGENT_RUNTIME_STORAGE_ERROR" : null);
  if (agentRuntimeSummary && typeof agentRuntimeSummary === "object") {
    agentRuntime = sanitizeAgentRuntimeSummary(agentRuntimeSummary);
  } else {
    const fallback = buildFallbackAgentRuntimeSummary(db, schemaState);
    agentRuntime = fallback.summary;
    if (!effectiveAgentInitError && fallback.initError) {
      effectiveAgentInitError = fallback.initError;
    }
  }

  let agentState = "not_started";
  let agentMessage = "尚未启用本地 Agent 接入";
  if (effectiveAgentInitError || FATAL_AGENT_ERROR_CODES.has(agentRuntime.last_error_code)) {
    agentState = "failed";
    agentMessage = "本地 Agent 运行时存储初始化异常";
  } else if (agentRuntime.enabled_providers.length === 0) {
    agentState = "not_started";
    agentMessage = "尚未启用本地 Agent 接入";
  } else {
    const enabledSet = new Set(agentRuntime.enabled_providers);
    const enabledSnapshots = (Array.isArray(agentRuntimeProviders) ? agentRuntimeProviders : [])
      .filter((provider) => provider && enabledSet.has(provider.providerId));
    const hasHealthIssue = enabledSnapshots.some((provider) => {
      const health = provider.health;
      if (!health) return false;
      return health.auth === "auth_required"
        || health.runtime === "outdated_binary"
        || health.runtime === "not_installed"
        || (health.cli != null && health.cli !== "ready")
        || (health.skill != null && health.skill !== "current");
    });
    const allEnabledAuthVerified = enabledSnapshots.length > 0
      && enabledSnapshots.every((provider) => provider.health?.auth === "verified");
    const hasRecoverableError = RECOVERABLE_AGENT_ERROR_CODES.has(agentRuntime.last_error_code)
      && !(agentRuntime.last_error_code === "AGENT_AUTH_REQUIRED" && allEnabledAuthVerified);

    if (hasHealthIssue || hasRecoverableError) {
      agentState = "needs_action";
      agentMessage = "本地 Agent 接入需要处理（请检查登录态、CLI Wrapper 或 Skill 状态）";
    } else {
      agentState = "healthy";
      agentMessage = `本地 Agent 运行时正常（已启用 ${agentRuntime.enabled_providers.length} 个，运行中 ${agentRuntime.active_runs} 个）`;
    }
  }
  components.push({
    id: "automation.agent",
    state: agentState,
    last_attempt_at: null,
    last_success_at: agentState === "healthy" ? currentIso : null,
    next_expected_at: null,
    message: agentMessage,
    action: null,
  });

  // Knowledge and its controlled work area, as epoch 2 describes them.
  //
  // These are metadata-only signals: counts, schema state and index freshness,
  // never source content, physical paths, nonces, cookies or queries. The
  // retired candidate, shadow, projection and workspace-index state machines
  // have no component here -- there is nothing left for them to report on, and
  // a green light for a subsystem that no longer exists is worse than no light.
  const knowledgeTables = ["knowledge_entries", "knowledge_revisions", "knowledge_sources", "workspace_resources", "workspace_operations", "knowledge_terms"];
  const knowledgeReady = schemaState.state === "v2" && knowledgeTables.every((table) => workspaceTableExists(db, table));
  const knowledgeCounts = { entries: {}, revisions: 0, sources: 0, resources: 0 };
  if (knowledgeReady) {
    knowledgeCounts.revisions = Number(db.prepare("SELECT COUNT(*) AS count FROM knowledge_revisions").get().count || 0);
    knowledgeCounts.sources = Number(db.prepare("SELECT COUNT(*) AS count FROM knowledge_sources").get().count || 0);
    knowledgeCounts.resources = Number(db.prepare("SELECT COUNT(*) AS count FROM workspace_resources").get().count || 0);
    knowledgeCounts.entries = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS count FROM knowledge_entries GROUP BY status ORDER BY status").all().map((row) => [row.status, Number(row.count)]));
  }
  components.push({
    id: "knowledge.store",
    state: knowledgeReady
      ? "healthy"
      : schemaState.state === "v1"
        ? "needs_action"
        : schemaState.state === "empty"
          ? "not_started"
          : "unknown",
    last_attempt_at: currentIso,
    last_success_at: knowledgeReady ? currentIso : null,
    next_expected_at: null,
    message: knowledgeReady
      ? "知识库运行在 epoch 2（七张知识表）"
      : schemaState.state === "v1"
        ? "本地数据库仍是 V1，需执行知识 V2 离线迁移后才能写入"
        : schemaState.state === "empty"
          ? "尚未初始化本地数据库"
          : "本地数据库 schema 状态无法确认",
    action: knowledgeReady ? null : schemaState.state === "v1" ? "run_knowledge_v2_migration" : null,
    details: { schema_state: schemaState.state, epoch: schemaState.epoch, counts: knowledgeCounts },
  });
  let indexState = "not_started";
  let indexMessage = "知识库尚未初始化，暂无可索引内容";
  let indexDetails = { tokenizer_version: TOKENIZER_VERSION, mismatched_entries: 0, total_entries: 0 };
  if (knowledgeReady) {
    const total = Number(db.prepare("SELECT COUNT(*) AS count FROM knowledge_entries").get().count || 0);
    const mismatched = Number(db.prepare("SELECT COUNT(*) AS count FROM knowledge_entries WHERE index_version <> ?").get(TOKENIZER_VERSION).count || 0);
    const termless = Number(db.prepare(`SELECT COUNT(*) AS count FROM knowledge_entries AS e
      WHERE e.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM knowledge_terms AS t WHERE t.entry_id = e.entry_id AND t.revision_id = e.current_revision_id)`).get().count || 0);
    indexDetails = { tokenizer_version: TOKENIZER_VERSION, mismatched_entries: mismatched, unindexed_entries: termless, total_entries: total };
    if (mismatched > 0 || termless > 0) {
      indexState = "stale";
      indexMessage = "知识索引与当前版本不一致，检索结果可能不完整";
    } else {
      indexState = "healthy";
      indexMessage = "知识索引与当前修订一致";
    }
  } else if (schemaState.state === "v1") {
    indexState = "unknown";
    indexMessage = "数据库仍为 V1，知识索引状态不适用";
  }
  components.push({
    id: "knowledge.index",
    state: indexState,
    last_attempt_at: null,
    last_success_at: indexState === "healthy" ? currentIso : null,
    next_expected_at: null,
    message: indexMessage,
    action: indexState === "stale" ? "rebuild_knowledge_index" : null,
    details: indexDetails,
  });
  const operationsReady = workspaceTableExists(db, "workspace_operations");
  let operationsState = "unknown";
  let operationsMessage = "工作区操作台账尚不可用";
  let operationsDetails = null;
  if (operationsReady) {
    const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS count FROM workspace_operations GROUP BY status ORDER BY status").all().map((row) => [row.status, Number(row.count)]));
    const kindCounts = db.prepare("SELECT kind, status, COUNT(*) AS count FROM workspace_operations GROUP BY kind, status ORDER BY kind, status").all().map((row) => ({ kind: row.kind, status: row.status, count: Number(row.count) }));
    const needsAction = Number(counts.needs_action || 0);
    const openWork = Number(counts.pending || 0) + Number(counts.running || 0);
    operationsState = needsAction > 0 ? "needs_action" : "healthy";
    operationsMessage = needsAction > 0
      ? "存在结果未知、需要人工核对的操作"
      : openWork > 0
        ? "工作区操作台账正常，有排队中的操作"
        : "工作区操作台账为空";
    operationsDetails = {
      status_counts: counts,
      kind_status_counts: kindCounts,
      oldest_open_at: db.prepare("SELECT MIN(created_at) AS created_at FROM workspace_operations WHERE status IN ('pending','running')").get()?.created_at || null,
    };
  }
  components.push({
    id: "workspace.operations",
    state: operationsState,
    last_attempt_at: null,
    last_success_at: operationsState === "healthy" ? currentIso : null,
    next_expected_at: null,
    message: operationsMessage,
    action: operationsState === "needs_action" ? "reconcile_workspace_operations" : null,
    details: operationsDetails,
  });

  // Calculate overall status by severity: needs_action > failed > stale > unknown > healthy.
  // not_started is an intentional first-run state; automation.agent and pipeline.daily are
  // externally scheduled by the user's Agent and must not make local mail sync look stale or unhealthy.
  const criticalComponents = components.filter(
    (c) => !["disabled", "not_started"].includes(c.state) && !NON_CRITICAL_COMPONENTS.has(c.id)
  );
  let overall = "healthy";

  if (criticalComponents.some((c) => c.state === "needs_action")) {
    overall = "needs_action";
  } else if (criticalComponents.some((c) => c.state === "failed")) {
    overall = "failed";
  } else if (criticalComponents.some((c) => c.state === "stale")) {
    overall = "stale";
  } else if (criticalComponents.some((c) => c.state === "unknown")) {
    overall = "unknown";
  }

  return {
    overall,
    components,
    data_flows: DATA_FLOWS,
    agent_runtime: agentRuntime,
  };
}
